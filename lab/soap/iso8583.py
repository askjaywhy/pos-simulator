"""ISO 8583:1987 ASCII packer / unpacker (primary bitmap, fields 2-49 used in card authorization).

Wire format produced by pack():
    MTI (4 digits) + primary bitmap (16 hex chars) + data elements in field-number order.
    Fixed-length numeric fields are left-padded with zeros, alphanumeric fields right-padded
    with spaces. LLVAR fields carry a 2-digit length prefix.
"""

import re

# field number -> (name, type, format, max length)
#   type:   n = digits, an = letters/digits/space, ans = printable ASCII
#   format: fixed or llvar
FIELDS = {
    2: ("Primary Account Number (PAN)", "n", "llvar", 19),
    3: ("Processing Code", "n", "fixed", 6),
    4: ("Amount, Transaction", "n", "fixed", 12),
    7: ("Transmission Date & Time (MMDDhhmmss)", "n", "fixed", 10),
    11: ("System Trace Audit Number (STAN)", "n", "fixed", 6),
    12: ("Local Transaction Time (hhmmss)", "n", "fixed", 6),
    13: ("Local Transaction Date (MMDD)", "n", "fixed", 4),
    14: ("Expiration Date (YYMM)", "n", "fixed", 4),
    18: ("Merchant Category Code", "n", "fixed", 4),
    22: ("POS Entry Mode", "n", "fixed", 3),
    25: ("POS Condition Code", "n", "fixed", 2),
    32: ("Acquiring Institution ID", "n", "llvar", 11),
    37: ("Retrieval Reference Number", "an", "fixed", 12),
    38: ("Authorization ID Response", "an", "fixed", 6),
    39: ("Response Code", "an", "fixed", 2),
    41: ("Card Acceptor Terminal ID", "ans", "fixed", 8),
    42: ("Card Acceptor ID (Merchant)", "ans", "fixed", 15),
    43: ("Card Acceptor Name/Location", "ans", "fixed", 40),
    49: ("Currency Code, Transaction", "n", "fixed", 3),
}

_TYPE_RE = {
    "n": re.compile(r"^[0-9]*$"),
    "an": re.compile(r"^[A-Za-z0-9 ]*$"),
    "ans": re.compile(r"^[\x20-\x7E]*$"),
}
_TYPE_LABEL = {"n": "digits only", "an": "letters, digits and spaces only", "ans": "printable ASCII only"}


class IsoError(Exception):
    """Validation or parsing error. code is a stable identifier for tests and SOAP faults."""

    def __init__(self, code, message, field=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.field = field


def _check_mti(mti):
    if not re.fullmatch(r"[0-9]{4}", mti or ""):
        raise IsoError("ISO_INVALID_MTI", f"MTI must be 4 digits, got {mti!r}")
    if mti[0] not in "012":
        raise IsoError("ISO_INVALID_MTI", f"MTI version digit must be 0, 1 or 2 (ISO 8583:1987/1993/2003), got {mti[0]}")


def _encode_field(num, value):
    if num not in FIELDS:
        raise IsoError("ISO_UNSUPPORTED_FIELD", f"DE{num} is not supported by this packer", num)
    name, ftype, fmt, maxlen = FIELDS[num]
    value = "" if value is None else str(value)
    if not _TYPE_RE[ftype].match(value):
        raise IsoError("ISO_FIELD_TYPE", f"DE{num} ({name}) must be {_TYPE_LABEL[ftype]}", num)
    if fmt == "llvar":
        if len(value) == 0 or len(value) > maxlen:
            raise IsoError("ISO_FIELD_LENGTH", f"DE{num} ({name}) length must be 1-{maxlen}, got {len(value)}", num)
        return f"{len(value):02d}{value}"
    if len(value) > maxlen:
        raise IsoError("ISO_FIELD_LENGTH", f"DE{num} ({name}) is fixed length {maxlen}, got {len(value)}", num)
    return value.rjust(maxlen, "0") if ftype == "n" else value.ljust(maxlen, " ")


def pack(mti, fields):
    """fields: {field_number: value}. Returns dict with packed message, hex, bitmap, length."""
    _check_mti(mti)
    if not fields:
        raise IsoError("ISO_NO_FIELDS", "at least one data element is required")
    nums = sorted(int(n) for n in fields)
    bits = 0
    body = []
    for n in nums:
        if n < 2 or n > 64:
            raise IsoError("ISO_UNSUPPORTED_FIELD", f"DE{n} is outside the primary bitmap (2-64)", n)
        bits |= 1 << (64 - n)
        body.append(_encode_field(n, fields[n] if n in fields else fields[str(n)]))
    bitmap = f"{bits:016X}"
    packed = mti + bitmap + "".join(body)
    return {"packed": packed, "hex": packed.encode("ascii").hex().upper(), "bitmap": bitmap, "length": len(packed), "mti": mti}


def unpack(packed):
    """Parse a packed ASCII message. Returns {mti, bitmap, fields: {num: value}}."""
    if packed is None or len(packed) < 20:
        raise IsoError("ISO_TRUNCATED", "message is shorter than MTI + primary bitmap (20 characters)")
    mti, bitmap = packed[:4], packed[4:20]
    _check_mti(mti)
    if not re.fullmatch(r"[0-9A-Fa-f]{16}", bitmap):
        raise IsoError("ISO_INVALID_BITMAP", f"primary bitmap must be 16 hex characters, got {bitmap!r}")
    bits = int(bitmap, 16)
    if bits & (1 << 63):
        raise IsoError("ISO_UNSUPPORTED_FIELD", "secondary bitmap (bit 1) is not supported", 1)

    pos = 20
    fields = {}
    for n in range(2, 65):
        if not bits & (1 << (64 - n)):
            continue
        if n not in FIELDS:
            raise IsoError("ISO_UNSUPPORTED_FIELD", f"bitmap sets DE{n}, which this unpacker does not support", n)
        name, ftype, fmt, maxlen = FIELDS[n]
        if fmt == "llvar":
            ll = packed[pos:pos + 2]
            if not re.fullmatch(r"[0-9]{2}", ll):
                raise IsoError("ISO_FIELD_LENGTH", f"DE{n} ({name}) has an invalid length prefix {ll!r}", n)
            size = int(ll)
            if size == 0 or size > maxlen:
                raise IsoError("ISO_FIELD_LENGTH", f"DE{n} ({name}) length prefix {size} exceeds max {maxlen}", n)
            pos += 2
        else:
            size = maxlen
        value = packed[pos:pos + size]
        if len(value) < size:
            raise IsoError("ISO_TRUNCATED", f"message ends inside DE{n} ({name}): expected {size} characters, found {len(value)}", n)
        if not _TYPE_RE[ftype].match(value):
            raise IsoError("ISO_FIELD_TYPE", f"DE{n} ({name}) must be {_TYPE_LABEL[ftype]}", n)
        fields[n] = value
        pos += size
    if pos != len(packed):
        raise IsoError("ISO_TRAILING_DATA", f"{len(packed) - pos} unexpected characters after the last data element")
    return {"mti": mti, "bitmap": bitmap.upper(), "fields": fields}


def mask_pan(pan):
    """PCI DSS display masking: first 6 and last 4 digits only."""
    if not pan or len(pan) < 10:
        return "*" * len(pan or "")
    return pan[:6] + "*" * (len(pan) - 10) + pan[-4:]
