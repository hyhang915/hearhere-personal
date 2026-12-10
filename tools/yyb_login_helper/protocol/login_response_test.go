package protocol

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestEmptyLoginResponseDoesNotExposeResponseContent(t *testing.T) {
	status := append(pbVar(1, 2), pbLen(2, []byte("private provider message"))...)
	inner := append(pbLen(1, status), pbLen(4, []byte("private token"))...)
	resp := append(pbLen(1, pbVar(1, 0)), pbLen(2, inner)...)
	diagnostic := emptyLoginResponse(resp).(*LoginResponseError)
	if diagnostic.Status == nil || *diagnostic.Status != 0 || diagnostic.InnerStatus == nil || *diagnostic.InnerStatus != 2 {
		t.Fatal("response status was lost")
	}
	encoded, err := json.Marshal(diagnostic)
	if err != nil || strings.Contains(string(encoded), "private") {
		t.Fatal("diagnostic exposed provider content")
	}
	if !strings.Contains(diagnostic.Shape, "2={1:bytes(") {
		t.Fatal("missing nested response shape")
	}
}

func TestExtractLoginCodeFromSuccessfulTransferResponse(t *testing.T) {
	resp := append(pbLen(1, pbVar(1, 0)), pbLen(2, pbLen(3, []byte("fixture-code")))...)
	if code := string(extractCode(resp)); code != "fixture-code" {
		t.Fatal("valid login response was not decoded")
	}
}

func TestErrorReasonUsesOnlyKnownProtocolWords(t *testing.T) {
	reason := safeErrorText([]byte("invalid appid private-secret-value-1234567890"))
	if !strings.HasPrefix(reason, "invalid appid ") || strings.Contains(reason, "private") || strings.Contains(reason, "123") {
		t.Fatal("unrecognized provider data was not redacted")
	}
}
