package protocol

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"testing"
)

func TestManualAuthRequestMatchesNativeSerializerFixture(t *testing.T) {
	// Upstream native-wire-layout-20261029.md records this synthetic fixture
	// from the official AppBaseRequest and ManualAuthRequest serializers.
	buffer := append(pbLen(1, []byte("synthetic-ticket")), pbLen(2, []byte("ticket-device"))...)
	got, err := buildManualAuthRequest(base64.StdEncoding.EncodeToString(buffer), []byte("0123456789abcdef"))
	if err != nil {
		t.Fatal(err)
	}
	want, err := hex.DecodeString("0a120a103031323334353637383961626364656610ed0e1a120a1073796e7468657469632d7469636b6574200438004006")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("synthetic ManualAuthRequest differs from native fixture:\n got %x\nwant %x", got, want)
	}
}
