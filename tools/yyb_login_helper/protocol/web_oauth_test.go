package protocol

import (
	"bytes"
	"errors"
	"net/url"
	"testing"
)

func webOAuthFixture() WebOAuthRequest {
	return WebOAuthRequest{
		AppID: "wx2a694105a6abbe6d", RedirectURI: "https://app.vocabgo.com/student/",
		Scope: "snsapi_userinfo", State: "fixture-state",
	}
}

func TestWebOAuthUsesWebCommandAndExactAuthorizationParameters(t *testing.T) {
	request := webOAuthFixture()
	if err := request.validate(); err != nil {
		t.Fatal(err)
	}
	plain := buildJSAPIPlaintext(123, request.AppID, webOAuthPath, webOAuthCommand,
		request.payload(), []byte("host-fixture"), []byte("device-fixture"))
	envelope := pbParse(plain)
	if envelope[7] != int64(1254) || !bytes.Equal(envelope[2].([]byte), webOAuthPath) {
		t.Fatal("web authorization was sent to the mini-program command")
	}
	body := pbParse(envelope[5].([]byte))
	authorize, err := url.Parse(string(body[2].([]byte)))
	if err != nil {
		t.Fatal(err)
	}
	query := authorize.Query()
	if query.Get("appid") != request.AppID || query.Get("redirect_uri") != request.RedirectURI ||
		query.Get("scope") != request.Scope || query.Get("state") != request.State ||
		authorize.Fragment != "wechat_redirect" {
		t.Fatal("authorization parameters were not preserved")
	}
}

func TestWebOAuthReplyRequiresExplicitSuccessAndMatchingCallback(t *testing.T) {
	request := webOAuthFixture()
	location := request.RedirectURI + "?code=fixture-code&state=" + request.State
	success := append(pbLen(1, pbVar(1, 0)), pbLen(6, []byte(location))...)
	nested := pbLen(2, success)
	code, err := request.parseReply(nested, 0)
	if err != nil || code != "fixture-code" {
		t.Fatalf("valid nested callback rejected: %v", err)
	}
	cases := [][]byte{
		pbLen(6, []byte(location)),
		append(pbLen(1, pbVar(1, 0)), pbLen(6, []byte(location+"&code=duplicate"))...),
		append(pbLen(1, pbVar(1, 0)), pbLen(6, []byte(request.RedirectURI+"?code=x&state=other"))...),
		append(pbLen(1, pbVar(1, 0)), pbLen(6, []byte("https://other.test/student/?code=x&state="+request.State))...),
		append(append([]byte{}, success...), pbLen(6, []byte(location))...),
	}
	for index, raw := range cases {
		if _, err := request.parseReply(raw, 0); err == nil {
			t.Fatalf("malformed callback %d accepted", index)
		}
	}
}

func TestWebOAuthRejectionKeepsNumericDiagnosticWithoutPayload(t *testing.T) {
	request := webOAuthFixture()
	status := int64(-12030)
	base := append(pbVar(1, uint64(status)), pbLen(2, []byte("user login privateidentifier"))...)
	_, err := request.parseReply(pbLen(1, base), 0)
	var rejection *WebOAuthResponseError
	var diagnostic *LoginResponseError
	if !errors.As(err, &rejection) || !errors.As(err, &diagnostic) {
		t.Fatal("business rejection did not preserve its type")
	}
	if diagnostic.InnerStatus == nil || *diagnostic.InnerStatus != status ||
		diagnostic.Reason != "user login [redacted]" {
		t.Fatal("numeric or sanitized diagnostic missing")
	}
	if err.Error() != "web OAuth business rejected" {
		t.Fatal("error exposes upstream payload")
	}
}

func TestWebOAuthDoesNotAcceptPreexistingCallbackCode(t *testing.T) {
	request := webOAuthFixture()
	request.RedirectURI += "?code=existing"
	if err := request.validate(); err == nil {
		t.Fatal("preexisting code accepted")
	}
}
