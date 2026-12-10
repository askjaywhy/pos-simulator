"""Unit tests for the ISO 8583 packer. Run: python -m unittest discover -s tests (from lab/soap)."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from iso8583 import IsoError, mask_pan, pack, unpack  # noqa: E402

AUTH = {2: "4111111111111111", 3: "000000", 4: "1999", 11: "123456", 14: "2812", 41: "TERM0001", 42: "MERCHANT01", 49: "840"}


class PackTests(unittest.TestCase):
    def test_bitmap_marks_exactly_the_present_fields(self):
        r = pack("0100", AUTH)
        bits = int(r["bitmap"], 16)
        present = [n for n in range(1, 65) if bits & (1 << (64 - n))]
        self.assertEqual(present, sorted(AUTH))

    def test_known_bitmap_value(self):
        # DE2, DE3, DE4, DE11 -> bits 2,3,4,11 -> 0111 0000 0010 0000 ... = 7020000000000000
        self.assertEqual(pack("0100", {2: "4111111111111111", 3: "0", 4: "1", 11: "1"})["bitmap"], "7020000000000000")

    def test_numeric_fixed_fields_are_zero_padded(self):
        packed = pack("0100", {4: "1999"})["packed"]
        self.assertEqual(packed, "0100" + "1000000000000000" + "000000001999")

    def test_alpha_fixed_fields_are_space_padded(self):
        packed = pack("0100", {41: "T1"})["packed"]
        self.assertTrue(packed.endswith("T1      "))

    def test_llvar_has_two_digit_length_prefix(self):
        packed = pack("0100", {2: "4111111111111111"})["packed"]
        self.assertTrue(packed.endswith("164111111111111111"))

    def test_hex_is_ascii_bytes(self):
        r = pack("0100", {39: "00"})
        self.assertEqual(bytes.fromhex(r["hex"]).decode("ascii"), r["packed"])

    def test_rejects_bad_input(self):
        cases = [
            ("01A0", {4: "1"}, "ISO_INVALID_MTI"),
            ("9100", {4: "1"}, "ISO_INVALID_MTI"),
            ("0100", {}, "ISO_NO_FIELDS"),
            ("0100", {4: "12.50"}, "ISO_FIELD_TYPE"),
            ("0100", {4: "1" * 13}, "ISO_FIELD_LENGTH"),
            ("0100", {2: "4" * 20}, "ISO_FIELD_LENGTH"),
            ("0100", {2: ""}, "ISO_FIELD_LENGTH"),
            ("0100", {39: "0!"}, "ISO_FIELD_TYPE"),
            ("0100", {5: "1"}, "ISO_UNSUPPORTED_FIELD"),
            ("0100", {70: "1"}, "ISO_UNSUPPORTED_FIELD"),
        ]
        for mti, fields, code in cases:
            with self.subTest(mti=mti, fields=fields):
                with self.assertRaises(IsoError) as cm:
                    pack(mti, fields)
                self.assertEqual(cm.exception.code, code)


class UnpackTests(unittest.TestCase):
    def test_round_trip_preserves_every_field(self):
        r = pack("0100", AUTH)
        u = unpack(r["packed"])
        self.assertEqual(u["mti"], "0100")
        self.assertEqual(u["bitmap"], r["bitmap"])
        self.assertEqual(u["fields"][2], "4111111111111111")
        self.assertEqual(u["fields"][4], "000000001999")
        self.assertEqual(u["fields"][42], "MERCHANT01     ")
        self.assertEqual(sorted(u["fields"]), sorted(AUTH))

    def test_rejects_malformed_messages(self):
        good = pack("0100", AUTH)["packed"]
        cases = [
            ("0100", "ISO_TRUNCATED"),
            ("0100ZZZZZZZZZZZZZZZZ", "ISO_INVALID_BITMAP"),
            (good[:-3], "ISO_TRUNCATED"),
            (good + "XYZ", "ISO_TRAILING_DATA"),
            ("0100" + "8000000000000000", "ISO_UNSUPPORTED_FIELD"),       # secondary bitmap bit
            ("0100" + "4000000000000000" + "2" + "41111", "ISO_FIELD_LENGTH"),  # bad LL prefix
            ("0100" + "4000000000000000" + "25" + "4" * 25, "ISO_FIELD_LENGTH"),  # LL > 19
            ("0100" + "1000000000000000" + "00000000ABCD", "ISO_FIELD_TYPE"),   # letters in DE4
            ("0100" + "0800000000000000" + "1", "ISO_UNSUPPORTED_FIELD"),       # DE5 not supported
        ]
        for msg, code in cases:
            with self.subTest(msg=msg[:30]):
                with self.assertRaises(IsoError) as cm:
                    unpack(msg)
                self.assertEqual(cm.exception.code, code)


class MaskTests(unittest.TestCase):
    def test_mask_keeps_first6_last4(self):
        self.assertEqual(mask_pan("4111111111111111"), "411111******1111")
        self.assertEqual(mask_pan("378282246310005"), "378282*****0005")


if __name__ == "__main__":
    unittest.main()
