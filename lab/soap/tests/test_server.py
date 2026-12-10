"""In-process tests for the SOAP service with mock POS simulator and risk APIs.
Run: python -m unittest discover -s tests   (from lab/soap; standard library only)
"""
import json
import os
import re
import sys
import threading
import unittest
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))

SOAP = "http://schemas.xmlsoap.org/soap/envelope/"
TNS = "urn:poslab:cardservicing:v1"
NS = {"s": SOAP, "cs": TNS}
BULLETS = "••••"


# ---------- mock downstream services ----------

class MockState:
    blocks = []
    next_block = 1


class MockHandler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _json(self, status, obj):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        if self.path == "/api/transactions/process":
            self.server.last_payment = body
            declined = {"4000000000000002": ("51", "Insufficient Funds"), "4000000000009987": ("41", "Lost Card")}
            code, reason = declined.get(body["card_number"], ("00", None))
            tid = "1f209977-0cf0-413a-a0ad-7cff9283ce18"
            return self._json(200, {"success": code == "00", "transaction_id": tid, "status": "APPROVED" if code == "00" else "DECLINED",
                                    "response_code": code, "decline_reason": reason, "auth_code": "AUTH1F2099" if code == "00" else None})
        if self.path == "/api/cards/blocks":
            masked = f"{BULLETS} {body['card'][-4:]}"
            if any(b["card_masked"] == masked for b in MockState.blocks):
                return self._json(409, {"error": f"{masked} already has an active block"})
            b = {"block_id": str(MockState.next_block), "card_masked": masked, "reason": body["reason"],
                 "source": f"analyst:{body['analyst']}", "active": True, "created_at": "2026-11-09T22:00:00.000Z"}
            MockState.next_block += 1
            MockState.blocks.append(b)
            return self._json(201, b)
        self._json(404, {"error": "not found"})

    def do_GET(self):
        if self.path.startswith("/api/cards/blocks"):
            return self._json(200, {"blocks": MockState.blocks})
        if self.path.startswith("/api/fraud/alerts"):
            return self._json(200, {"alerts": [{"alert_id": "1"}, {"alert_id": "2"}] if "card=1117" in self.path else []})
        if self.path.startswith("/api/disputes"):
            return self._json(200, {"disputes": [{"card_masked": f"{BULLETS} 1117"}]})
        self._json(404, {})


def start(server_cls, handler):
    srv = server_cls(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


MOCK = start(ThreadingHTTPServer, MockHandler)
os.environ["POS_API"] = f"http://127.0.0.1:{MOCK.server_port}/api"
os.environ["RISK_API"] = f"http://127.0.0.1:{MOCK.server_port}/api"
import server  # noqa: E402  (reads POS_API / RISK_API at import)

SOAP_SRV = start(ThreadingHTTPServer, server.Handler)
URL = f"http://127.0.0.1:{SOAP_SRV.server_port}/soap/CardServicing"


def call(op_xml, envelope_ns=SOAP):
    body = (f'<soapenv:Envelope xmlns:soapenv="{envelope_ns}" xmlns:cs="{TNS}"><soapenv:Header/>'
            f"<soapenv:Body>{op_xml}</soapenv:Body></soapenv:Envelope>").encode()
    return post(body)


def post(raw):
    req = urllib.request.Request(URL, data=raw, headers={"Content-Type": "text/xml; charset=utf-8"})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, ET.fromstring(r.read())
    except urllib.error.HTTPError as e:
        return e.code, ET.fromstring(e.read())


def body_child(doc):
    return doc.find("s:Body", NS)[0]


def fault_code(doc):
    return doc.find("s:Body/s:Fault/detail/cs:ServiceFault/cs:ErrorCode", NS).text


def pack_req(mti, fields):
    f = "".join(f"<cs:Field><cs:Number>{n}</cs:Number><cs:Value>{v}</cs:Value></cs:Field>" for n, v in fields)
    return f"<cs:PackIsoMessage><cs:Mti>{mti}</cs:Mti>{f}</cs:PackIsoMessage>"


AUTH_FIELDS = [(2, "4111111111111111"), (3, "000000"), (4, "000000001999"), (11, "000123"), (14, "2812"),
               (41, "TERM0001"), (42, "MERCHANT01"), (49, "840")]


class SoapServiceTests(unittest.TestCase):
    def test_wsdl_served_with_real_address(self):
        with urllib.request.urlopen(URL + "?wsdl") as r:
            wsdl = r.read().decode()
        self.assertIn('targetNamespace="urn:poslab:cardservicing:v1"', wsdl)
        self.assertIn(f'location="http://127.0.0.1:{SOAP_SRV.server_port}/soap/CardServicing"', wsdl)
        self.assertNotIn("{{SERVICE_URL}}", wsdl)
        with urllib.request.urlopen(URL + "?WSDL=") as r:  # SoapUI / REST Assured variants
            self.assertIn("CardServicingService", r.read().decode())

    def test_pack_then_unpack_round_trip(self):
        status, doc = call(pack_req("0100", AUTH_FIELDS))
        self.assertEqual(status, 200)
        r = body_child(doc)
        packed = r.find("cs:Packed", NS).text
        self.assertTrue(packed.startswith("0100" + r.find("cs:Bitmap", NS).text))
        self.assertEqual(int(r.find("cs:Length", NS).text), len(packed))

        status, doc = call(f"<cs:UnpackIsoMessage><cs:Packed>{packed}</cs:Packed></cs:UnpackIsoMessage>")
        self.assertEqual(status, 200)
        fields = {int(f.find("cs:Number", NS).text): f.find("cs:Value", NS).text for f in body_child(doc).findall("cs:Field", NS)}
        self.assertEqual(sorted(fields), [n for n, _ in AUTH_FIELDS])
        self.assertEqual(fields[2], "411111******1111", "PAN must come back masked")
        self.assertEqual(fields[4], "000000001999")
        self.assertEqual(fields[42], "MERCHANT01     ")

    def test_unpack_accepts_hex(self):
        _, doc = call(pack_req("0100", [(4, "1"), (39, "00")]))
        hexmsg = body_child(doc).find("cs:PackedHex", NS).text
        status, doc = call(f"<cs:UnpackIsoMessage><cs:PackedHex>{hexmsg}</cs:PackedHex></cs:UnpackIsoMessage>")
        self.assertEqual(status, 200)
        self.assertEqual(body_child(doc).find("cs:Mti", NS).text, "0100")

    def test_authorize_approved_builds_0110(self):
        _, doc = call(pack_req("0100", AUTH_FIELDS))
        packed = body_child(doc).find("cs:Packed", NS).text
        status, doc = call(f"<cs:AuthorizeIso><cs:Packed>{packed}</cs:Packed></cs:AuthorizeIso>")
        self.assertEqual(status, 200)
        r = body_child(doc)
        self.assertEqual(r.find("cs:Mti", NS).text, "0110")
        self.assertEqual(r.find("cs:ResponseCode", NS).text, "00")
        self.assertEqual(r.find("cs:AuthCode", NS).text, "1F2099")
        self.assertEqual(r.find("cs:MaskedPan", NS).text, "411111******1111")
        self.assertEqual(MOCK.last_payment["amount"], 19.99, "DE4 cents must convert exactly")
        self.assertEqual(MOCK.last_payment["exp_date"], "12/28", "DE14 YYMM must become MM/YY")

        from iso8583 import unpack
        resp = unpack(r.find("cs:Packed", NS).text)
        self.assertEqual(resp["mti"], "0110")
        self.assertEqual(resp["fields"][39], "00")
        self.assertEqual(resp["fields"][38], "1F2099")
        self.assertEqual(resp["fields"][11], "000123", "STAN must be echoed")

    def test_authorize_decline_sets_de39(self):
        fields = [(2, "4000000000000002"), (4, "000000002000"), (14, "2812")]
        _, doc = call(pack_req("0100", fields))
        packed = body_child(doc).find("cs:Packed", NS).text
        _, doc = call(f"<cs:AuthorizeIso><cs:Packed>{packed}</cs:Packed></cs:AuthorizeIso>")
        r = body_child(doc)
        self.assertEqual(r.find("cs:ResponseCode", NS).text, "51")
        self.assertIsNone(r.find("cs:AuthCode", NS))
        from iso8583 import unpack
        f = unpack(r.find("cs:Packed", NS).text)["fields"]
        self.assertEqual(f[39], "51", "DE39 must carry the decline code (unlike simulator DEF-002)")
        self.assertNotIn(38, f)

    def test_card_inquiry_and_block(self):
        status, doc = call("<cs:CardInquiry><cs:CardLast4>1117</cs:CardLast4></cs:CardInquiry>")
        r = body_child(doc)
        self.assertEqual(r.find("cs:Status", NS).text, "ACTIVE")
        self.assertEqual(r.find("cs:OpenAlerts", NS).text, "2")
        self.assertEqual(r.find("cs:OpenDisputes", NS).text, "1")

        status, doc = call("<cs:BlockCard><cs:CardLast4>1117</cs:CardLast4><cs:Reason>lost</cs:Reason></cs:BlockCard>")
        self.assertEqual(status, 200)
        self.assertEqual(body_child(doc).find("cs:Status", NS).text, "BLOCKED")

        _, doc = call("<cs:CardInquiry><cs:CardLast4>1117</cs:CardLast4></cs:CardInquiry>")
        r = body_child(doc)
        self.assertEqual(r.find("cs:Status", NS).text, "BLOCKED")
        self.assertEqual(r.find("cs:Block/cs:Reason", NS).text, "lost")

        status, doc = call("<cs:BlockCard><cs:CardLast4>1117</cs:CardLast4><cs:Reason>again</cs:Reason></cs:BlockCard>")
        self.assertEqual(status, 500)
        self.assertEqual(fault_code(doc), "CARD_ALREADY_BLOCKED")

    def test_faults(self):
        cases = [
            (pack_req("01A0", [(4, "1")]), "ISO_INVALID_MTI", "Client"),
            (pack_req("0100", [(4, "12.50")]), "ISO_FIELD_TYPE", "Client"),
            (pack_req("0100", [(2, "4" * 20)]), "ISO_FIELD_LENGTH", "Client"),
            (pack_req("0100", [(4, "1"), (4, "2")]), "ISO_DUPLICATE_FIELD", "Client"),
            (pack_req("0100", [(5, "1")]), "ISO_UNSUPPORTED_FIELD", "Client"),
            ("<cs:UnpackIsoMessage><cs:Packed>0100</cs:Packed></cs:UnpackIsoMessage>", "ISO_TRUNCATED", "Client"),
            ("<cs:UnpackIsoMessage><cs:PackedHex>ZZ</cs:PackedHex></cs:UnpackIsoMessage>", "ISO_INVALID_HEX", "Client"),
            ("<cs:UnpackIsoMessage/>", "INVALID_REQUEST", "Client"),
            ("<cs:CardInquiry><cs:CardLast4>11a7</cs:CardLast4></cs:CardInquiry>", "INVALID_REQUEST", "Client"),
            ("<cs:DeleteEverything/>", "UNKNOWN_OPERATION", "Client"),
        ]
        for op_xml, code, side in cases:
            with self.subTest(code=code):
                status, doc = call(op_xml)
                self.assertEqual(status, 500)
                self.assertEqual(doc.find("s:Body/s:Fault/faultcode", NS).text, f"soapenv:{side}")
                self.assertEqual(fault_code(doc), code)

    def test_authorize_requires_0100_and_fields(self):
        _, doc = call(pack_req("0200", [(2, "4111111111111111"), (4, "1"), (14, "2812")]))
        status, doc = call(f"<cs:AuthorizeIso><cs:Packed>{body_child(doc).find('cs:Packed', NS).text}</cs:Packed></cs:AuthorizeIso>")
        self.assertEqual(fault_code(doc), "ISO_UNEXPECTED_MTI")
        _, doc = call(pack_req("0100", [(2, "4111111111111111"), (4, "1")]))
        status, doc = call(f"<cs:AuthorizeIso><cs:Packed>{body_child(doc).find('cs:Packed', NS).text}</cs:Packed></cs:AuthorizeIso>")
        self.assertEqual(fault_code(doc), "ISO_MISSING_FIELD")
        self.assertEqual(doc.find("s:Body/s:Fault/detail/cs:ServiceFault/cs:Field", NS).text, "14")

    def test_protocol_errors(self):
        status, doc = post(b"<not-xml")
        self.assertEqual(fault_code(doc), "XML_MALFORMED")
        status, doc = post(b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x>&e;</x>')
        self.assertEqual(fault_code(doc), "XML_DTD_NOT_ALLOWED")
        status, doc = call("<cs:CardInquiry><cs:CardLast4>1111</cs:CardLast4></cs:CardInquiry>",
                           envelope_ns="http://www.w3.org/2003/05/soap-envelope")
        self.assertEqual(doc.find("s:Body/s:Fault/faultcode", NS).text, "soapenv:VersionMismatch")


if __name__ == "__main__":
    unittest.main()
