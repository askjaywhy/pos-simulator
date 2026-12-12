package lab.api;

import io.restassured.response.Response;
import lab.support.Api;
import lab.support.Config;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.util.List;
import java.util.Map;

import static io.restassured.RestAssured.given;
import static org.hamcrest.MatcherAssert.assertThat;
import static org.hamcrest.Matchers.*;

/**
 * REST Assured tests for the Card Servicing SOAP service. REST Assured parses SOAP XML
 * with GPath, ignoring namespace prefixes, so paths read Envelope.Body.&lt;Operation&gt;...
 */
@DisplayName("Card Servicing SOAP service")
class SoapServiceTest {

    private static final String NS = "urn:poslab:cardservicing:v1";

    private static String envelope(String operation) {
        return "<soapenv:Envelope xmlns:soapenv=\"http://schemas.xmlsoap.org/soap/envelope/\" xmlns:cs=\"" + NS + "\">"
                + "<soapenv:Header/><soapenv:Body>" + operation + "</soapenv:Body></soapenv:Envelope>";
    }

    private static Response soap(String action, String operation) {
        return given().baseUri(Config.SOAP_URL)
                .contentType("text/xml; charset=UTF-8")
                .header("SOAPAction", NS + "/" + action)
                .body(envelope(operation))
                .when().post();
    }

    private static String packRequest(String mti, String... numberValuePairs) {
        StringBuilder sb = new StringBuilder("<cs:PackIsoMessage><cs:Mti>").append(mti).append("</cs:Mti>");
        for (int i = 0; i < numberValuePairs.length; i += 2) {
            sb.append("<cs:Field><cs:Number>").append(numberValuePairs[i]).append("</cs:Number><cs:Value>")
              .append(numberValuePairs[i + 1]).append("</cs:Value></cs:Field>");
        }
        return sb.append("</cs:PackIsoMessage>").toString();
    }

    private static String pack(String mti, String... pairs) {
        return soap("PackIsoMessage", packRequest(mti, pairs)).then().statusCode(200)
                .extract().path("Envelope.Body.PackIsoMessageResponse.Packed");
    }

    private static final String[] AUTH = {
            "2", "4111111111111111", "3", "000000", "4", "000000001999", "11", "000123",
            "14", Api.testExpDe14(), "41", "TERM0001", "42", "SOAP-" + Api.RUN, "49", "840"};

    @Test
    @DisplayName("WSDL is published with all five operations")
    void wsdl() {
        given().baseUri(Config.SOAP_URL).queryParam("wsdl", "")
                .when().get()
                .then().statusCode(200)
                .body("definitions.@targetNamespace", equalTo(NS))
                .body("definitions.portType.operation.@name",
                        hasItems("PackIsoMessage", "UnpackIsoMessage", "AuthorizeIso", "CardInquiry", "BlockCard"));
    }

    @Test
    @DisplayName("pack produces the right bitmap and padding; unpack restores every field with PAN masked")
    void packUnpackRoundTrip() {
        Response packed = soap("PackIsoMessage", packRequest("0100", AUTH));
        packed.then().statusCode(200)
                .body("Envelope.Body.PackIsoMessageResponse.Bitmap", equalTo("7024000000C08000"))
                .body("Envelope.Body.PackIsoMessageResponse.Packed", startsWith("01007024000000C08000164111111111111111"));
        String message = packed.path("Envelope.Body.PackIsoMessageResponse.Packed");

        soap("UnpackIsoMessage", "<cs:UnpackIsoMessage><cs:Packed>" + message + "</cs:Packed></cs:UnpackIsoMessage>")
                .then().statusCode(200)
                .body("Envelope.Body.UnpackIsoMessageResponse.Mti", equalTo("0100"))
                .body("Envelope.Body.UnpackIsoMessageResponse.Field.size()", equalTo(8))
                .body("Envelope.Body.UnpackIsoMessageResponse.Field.find { it.Number.text() == '2' }.Value", equalTo("411111******1111"))
                .body("Envelope.Body.UnpackIsoMessageResponse.Field.find { it.Number.text() == '4' }.Value", equalTo("000000001999"))
                .body("Envelope.Body.UnpackIsoMessageResponse.Field.find { it.Number.text() == '11' }.Value", equalTo("000123"));
    }

    @Test
    @DisplayName("AuthorizeIso: SOAP 0100 is approved and lands in the simulator with the exact amount")
    void authorizeApprovedCrossChecksRest() {
        String request = pack("0100", AUTH);
        Response auth = soap("AuthorizeIso", "<cs:AuthorizeIso><cs:Packed>" + request + "</cs:Packed></cs:AuthorizeIso>");
        auth.then().statusCode(200)
                .body("Envelope.Body.AuthorizeIsoResponse.Mti", equalTo("0110"))
                .body("Envelope.Body.AuthorizeIsoResponse.ResponseCode", equalTo("00"))
                .body("Envelope.Body.AuthorizeIsoResponse.AuthCode", matchesPattern("^[0-9A-F]{6}$"))
                .body("Envelope.Body.AuthorizeIsoResponse.MaskedPan", equalTo("411111******1111"));
        String txnId = auth.path("Envelope.Body.AuthorizeIsoResponse.TransactionId");

        // same transaction through the simulator's REST API: amount converted from DE4 cents exactly
        given().spec(Api.pos()).get("/transactions/{id}", txnId)
                .then().statusCode(200)
                .body("amount", equalTo(19.99f))
                .body("merchant_id", equalTo("SOAP-" + Api.RUN))
                .body("status", equalTo("APPROVED"));
    }

    @Test
    @DisplayName("AuthorizeIso: decline is carried in DE39 of the packed 0110")
    void authorizeDeclineSetsDe39() {
        String request = pack("0100", "2", "4000000000000002", "4", "000000002000", "14", Api.testExpDe14());
        String response = soap("AuthorizeIso", "<cs:AuthorizeIso><cs:Packed>" + request + "</cs:Packed></cs:AuthorizeIso>")
                .then().statusCode(200)
                .body("Envelope.Body.AuthorizeIsoResponse.ResponseCode", equalTo("51"))
                .body("Envelope.Body.AuthorizeIsoResponse.Status", equalTo("DECLINED"))
                .extract().path("Envelope.Body.AuthorizeIsoResponse.Packed");

        soap("UnpackIsoMessage", "<cs:UnpackIsoMessage><cs:Packed>" + response + "</cs:Packed></cs:UnpackIsoMessage>")
                .then().statusCode(200)
                .body("Envelope.Body.UnpackIsoMessageResponse.Mti", equalTo("0110"))
                .body("Envelope.Body.UnpackIsoMessageResponse.Field.find { it.Number.text() == '39' }.Value", equalTo("51"))
                // No DE38 (auth ID response) on a decline. find{} returns an empty node, not null, when the
                // field is absent, so count the matches instead of using emptyOrNullString().
                .body("Envelope.Body.UnpackIsoMessageResponse.Field.findAll { it.Number.text() == '38' }.size()", equalTo(0));
    }

    @Test
    @DisplayName("BlockCard and CardInquiry agree with the risk service REST API")
    void blockAndInquiry() {
        releaseActiveBlock("1117");
        soap("CardInquiry", "<cs:CardInquiry><cs:CardLast4>1117</cs:CardLast4></cs:CardInquiry>")
                .then().statusCode(200).body("Envelope.Body.CardInquiryResponse.Status", equalTo("ACTIVE"));

        soap("BlockCard", "<cs:BlockCard><cs:CardLast4>1117</cs:CardLast4><cs:Reason>SOAP test " + Api.RUN + "</cs:Reason></cs:BlockCard>")
                .then().statusCode(200).body("Envelope.Body.BlockCardResponse.Status", equalTo("BLOCKED"));

        soap("CardInquiry", "<cs:CardInquiry><cs:CardLast4>1117</cs:CardLast4></cs:CardInquiry>")
                .then().statusCode(200)
                .body("Envelope.Body.CardInquiryResponse.Status", equalTo("BLOCKED"))
                .body("Envelope.Body.CardInquiryResponse.Block.Reason", equalTo("SOAP test " + Api.RUN));

        soap("BlockCard", "<cs:BlockCard><cs:CardLast4>1117</cs:CardLast4><cs:Reason>again</cs:Reason></cs:BlockCard>")
                .then().statusCode(500)
                .body("Envelope.Body.Fault.detail.ServiceFault.ErrorCode", equalTo("CARD_ALREADY_BLOCKED"));

        releaseActiveBlock("1117");
        soap("CardInquiry", "<cs:CardInquiry><cs:CardLast4>1117</cs:CardLast4></cs:CardInquiry>")
                .then().statusCode(200).body("Envelope.Body.CardInquiryResponse.Status", equalTo("ACTIVE"));
    }

    @ParameterizedTest(name = "fault {1} for {0}")
    @CsvSource(delimiter = '|', value = {
            "PAN longer than 19 digits      | ISO_FIELD_LENGTH",
            "letters in numeric DE4         | ISO_FIELD_TYPE",
            "non-numeric MTI                | ISO_INVALID_MTI",
            "same field twice               | ISO_DUPLICATE_FIELD",
            "truncated packed message       | ISO_TRUNCATED",
            "unknown operation              | UNKNOWN_OPERATION"
    })
    void faults(String label, String errorCode) {
        String op = switch (errorCode) {
            case "ISO_FIELD_LENGTH" -> packRequest("0100", "2", "41111111111111111111");
            case "ISO_FIELD_TYPE" -> packRequest("0100", "4", "12.50");
            case "ISO_INVALID_MTI" -> packRequest("01A0", "4", "1");
            case "ISO_DUPLICATE_FIELD" -> packRequest("0100", "4", "1", "4", "2");
            case "ISO_TRUNCATED" -> "<cs:UnpackIsoMessage><cs:Packed>0100702400</cs:Packed></cs:UnpackIsoMessage>";
            default -> "<cs:VoidTransaction/>";
        };
        soap("Any", op).then()
                .statusCode(500) // SOAP 1.1: faults use HTTP 500
                .body("Envelope.Body.Fault.faultcode", equalTo("soapenv:Client"))
                .body("Envelope.Body.Fault.detail.ServiceFault.ErrorCode", equalTo(errorCode))
                .body("Envelope.Body.Fault.faultstring", not(emptyOrNullString()));
    }

    @Test
    @DisplayName("SOAP 1.2 envelope gets a VersionMismatch fault")
    void soap12Rejected() {
        given().baseUri(Config.SOAP_URL).contentType("application/soap+xml; charset=UTF-8")
                .body("<env:Envelope xmlns:env=\"http://www.w3.org/2003/05/soap-envelope\"><env:Body>"
                        + "<cs:CardInquiry xmlns:cs=\"" + NS + "\"><cs:CardLast4>1111</cs:CardLast4></cs:CardInquiry></env:Body></env:Envelope>")
                .when().post()
                .then().statusCode(500)
                .body("Envelope.Body.Fault.faultcode", equalTo("soapenv:VersionMismatch"));
    }

    private static void releaseActiveBlock(String last4) {
        List<Map<String, Object>> blocks = given().spec(Api.risk()).queryParam("active", "true")
                .get("/cards/blocks").path("blocks");
        for (Map<String, Object> b : blocks) {
            if (String.valueOf(b.get("card_masked")).endsWith(last4)) {
                given().spec(Api.risk()).body(Map.of("analyst", "java-tests")).post("/cards/blocks/{id}/release", b.get("block_id"));
            }
        }
    }
}
