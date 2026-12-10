package protocol

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"net/url"
	"testing"
)

func TestWebA8KeyMatchesIndependentWireVector(t *testing.T) {
	base, _ := hex.DecodeString("0a0a73657373696f6e6b657910b9601a0364657620ff8d9c98062a0757696e646f77733000")
	want := "0a250a0a73657373696f6e6b657910b9601a0364657620ff8d9c98062a0757696e646f77733000100222020a002a020a0032020a003a1e0a1c68747470733a2f2f6578616d706c652e636f6d2f63616c6c6261636b48005001700278648001008a010457494649900100980100"
	if got := hex.EncodeToString(buildWebA8KeyRequest(base, "https://example.com/callback")); got != want {
		t.Fatalf("A8Key wire differs from independent vector:\n%s", got)
	}
}

func TestWebA8KeyUsesIndependentRouteWithAuthenticatedPayload(t *testing.T) {
	request := webOAuthFixture()
	session := AppSession{
		SendKey: bytes.Repeat([]byte{1}, 16), UIN: 123,
		F9: []byte("fixture"), DeviceID: []byte("fixture-device"),
	}
	payload := buildWebA8KeyRequest(
		sessionInfo(123, windowsName, []byte("fixture-mac")), request.authorizationURL(false),
	)
	envelope, err := buildRoutedPacket(session, payload, webA8KeyCommand, webA8KeyPath)
	if err != nil {
		t.Fatal(err)
	}
	if int(binary.BigEndian.Uint32(envelope[:4])) != len(envelope)-4 {
		t.Fatal("invalid envelope size")
	}
	offset := 4
	for _, expected := range [][]byte{webA8KeyPath, transferHost} {
		length := int(binary.BigEndian.Uint16(envelope[offset : offset+2]))
		offset += 2
		if !bytes.Equal(envelope[offset:offset+length], expected) {
			t.Fatal("wrong route")
		}
		offset += length
	}
	packet, err := parseShortlink(envelope[offset+4:])
	if err != nil || packet.Cmd != 5112 {
		t.Fatal("A8Key used the transfer command")
	}
	_, _, headerLength, err := decodeWpkgHead(packet.Body)
	if err != nil {
		t.Fatal(err)
	}
	compressed, err := aesGCMDecryptLayout(session.SendKey, nil, packet.Body[headerLength:])
	if err != nil {
		t.Fatal(err)
	}
	got, err := lz4Decompress(compressed)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatal("A8Key payload changed during encryption")
	}
}

func TestWebA8KeyRejectsMissingStatusAndMismatchedOAuthTarget(t *testing.T) {
	request := webOAuthFixture()
	auth := request.authorizationURL(false) + "&uin=fixture&key=fixture"
	valid := append(pbLen(1, pbVar(1, 0)), pbLen(2, []byte(auth))...)
	if got, err := request.parseA8KeyReply(valid); err != nil || got != auth {
		t.Fatalf("valid authorization URL rejected: %v", err)
	}
	parsed, _ := url.Parse(auth)
	query := parsed.Query()
	query.Set("state", "other-browser")
	parsed.RawQuery = query.Encode()
	for _, raw := range [][]byte{
		pbLen(2, []byte(auth)),
		append(pbLen(1, pbVar(1, 0)), pbLen(2, []byte(parsed.String()))...),
		append(pbLen(1, pbVar(1, 0)), pbLen(2, []byte("https://other.test/"))...),
		append(append([]byte{}, valid...), pbLen(2, []byte(auth))...),
	} {
		if _, err := request.parseA8KeyReply(raw); err == nil {
			t.Fatal("invalid authorization reply accepted")
		}
	}
}

func TestWebA8KeyRejectionExposesOnlySafeDiagnostic(t *testing.T) {
	request := webOAuthFixture()
	status := int64(-1)
	base := append(pbVar(1, uint64(status)), pbLen(2, []byte("privateaccountidentifier"))...)
	_, err := request.parseA8KeyReply(pbLen(1, base))
	var rejected *WebA8KeyResponseError
	var diagnostic *LoginResponseError
	if !errors.As(err, &rejected) || !errors.As(err, &diagnostic) ||
		*diagnostic.InnerStatus != -1 || diagnostic.Reason != "[redacted]" {
		t.Fatal("safe business diagnostic missing")
	}
}
