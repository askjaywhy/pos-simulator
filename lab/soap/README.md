# Card Servicing SOAP service

A SOAP 1.1 (document/literal) service for practicing SOAP and **ISO 8583 packet testing**. It packs and unpacks card messages, sends packed authorizations through the POS simulator, and services cards through the risk service.

- WSDL: **http://localhost:3003/soap/CardServicing?wsdl**
- Built in Python with the standard library only. The unit and service tests run during `docker build`, so the image won't build if a test fails.

| Operation | What it does |
|---|---|
| `PackIsoMessage` | Structured fields in, packed ISO 8583 message out (MTI + bitmap + data elements), plus hex |
| `UnpackIsoMessage` | Packed message (ASCII or hex) in, fields with names and types out. **PAN is returned masked.** |
| `AuthorizeIso` | Packed **0100** in → unpacked → sent to the POS simulator → packed **0110** out with DE38 (auth code) and DE39 (response code) |
| `CardInquiry` | Card status (ACTIVE / BLOCKED), block details, open fraud alerts and disputes, read from the risk service |
| `BlockCard` | Places a fraud block through the risk service |

Errors come back as SOAP faults (HTTP 500), with `faultcode` set to `soapenv:Client` or `soapenv:Server` and a `ServiceFault` detail: `ErrorCode`, `Message`, and `Field` (the data element number, when relevant). Error codes: `ISO_INVALID_MTI`, `ISO_INVALID_BITMAP`, `ISO_FIELD_TYPE`, `ISO_FIELD_LENGTH`, `ISO_TRUNCATED`, `ISO_TRAILING_DATA`, `ISO_UNSUPPORTED_FIELD`, `ISO_DUPLICATE_FIELD`, `ISO_INVALID_HEX`, `ISO_UNEXPECTED_MTI`, `ISO_MISSING_FIELD`, `CARD_ALREADY_BLOCKED`, `INVALID_REQUEST`, `UNKNOWN_OPERATION`, `XML_MALFORMED`, `XML_DTD_NOT_ALLOWED` (XXE protection), `SOAP_VERSION_MISMATCH`, and `DOWNSTREAM_UNAVAILABLE` / `DOWNSTREAM_REJECTED`.

### Packing rules (ISO 8583:1987, ASCII)
`MTI (4)` + `primary bitmap (16 hex)` + data elements in field order.
- Fixed numeric fields are left-padded with zeros (DE4 `1999` → `000000001999`).
- Fixed alphanumeric fields are right-padded with spaces.
- LLVAR fields (DE2, DE32) carry a 2-digit length prefix (`16` + 16-digit PAN).

Supported fields: 2, 3, 4, 7, 11, 12, 13, 14, 18, 22, 25, 32, 37, 38, 39, 41, 42, 43, 49.

## Test it in SoapUI

SoapUI Open Source is free from soapui.org. The posting mentions SoapSonar and WSDL Weaver; SoapUI covers the same skills: WSDL import, request building, assertions, and property transfer.

1. **New SOAP project.** File → New SOAP Project. For Initial WSDL, enter `http://localhost:3003/soap/CardServicing?wsdl` and keep "Create Requests" checked. SoapUI generates a request for every operation.
2. **Send a request.** Open `PackIsoMessage → Request 1`, paste the body from `requests/01-PackIsoMessage.xml`, and press the green ▶. Check that `Bitmap` = `7024000000C08000`.
3. **Unpack it.** Copy `Packed` into `requests/02-UnpackIsoMessage.xml` and send it. Every field comes back, and DE2 shows `411111******1111`.
4. **Authorize it.** Send the same packed message with `requests/03-AuthorizeIso.xml`. You get a packed **0110** back. Unpack it and confirm DE39 = `00` and DE38 is the auth code.
5. **Add assertions.** In the request window, click **Assertions** (bottom) → **+** and add:
   - **SOAP Response** and **Not SOAP Fault**
   - **Schema Compliance**, which validates the response against the WSDL
   - **XPath Match**:
     ```
     declare namespace cs='urn:poslab:cardservicing:v1';
     //cs:AuthorizeIsoResponse/cs:ResponseCode
     ```
     Expected result: `00`
6. **Build a test case that chains calls.** Right-click the project → New TestSuite → New TestCase. Add the PackIsoMessage request, then a **Property Transfer** step (source: XPath `//cs:Packed` from the Pack response; target: the `Packed` element in the next request), then AuthorizeIso. Run the test case: one click packs, authorizes and asserts.
7. **Negative tests.** Send `requests/06-Fault-FieldTooLong.xml` and add assertions for **SOAP Fault** and an XPath on `//cs:ErrorCode` = `ISO_FIELD_LENGTH`.

## Exercises
1. **Boundaries.** Pack DE2 with 19 digits (passes) and 20 digits (fault). Pack DE4 with 12 digits (passes) and 13 (fault). Pack DE41 with 9 characters.
2. **Corrupt packets.** Take a packed message, change one bitmap character, then try removing the last 3 characters and adding 3 extra. Confirm you get `ISO_INVALID_BITMAP`, `ISO_TRUNCATED` and `ISO_TRAILING_DATA`.
3. **Hex.** Unpack using `PackedHex` instead of `Packed`. Then send an odd-length hex string.
4. **Decline path.** Authorize card `4000000000000002` (DE14 `2812`). Confirm DE39 = `51` in the packed 0110 and no DE38. Compare with simulator defect **DEF-002**, where the simulator's own ISO message says `00`.
5. **Security.** Send an envelope containing `<!DOCTYPE ...>` (expect `XML_DTD_NOT_ALLOWED`), and a SOAP 1.2 envelope (expect a `VersionMismatch` fault).
6. **Card servicing round trip.** BlockCard `1117`, run CardInquiry (BLOCKED), release the block in the Risk Console, then run CardInquiry again (ACTIVE).

## Automated tests
- `tests/test_iso8583.py` (10) and `tests/test_server.py` (9): run with `python -m unittest discover -s tests`. They run during the Docker build.
- `java-tests/.../SoapServiceTest.java`: REST Assured tests against the live service, including a check that a SOAP authorization appears in the simulator's REST API with the exact amount.
