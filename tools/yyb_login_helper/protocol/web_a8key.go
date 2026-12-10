package protocol

import (
	"errors"
	"net/url"
)

const webA8KeyCommand = 5112

var webA8KeyPath = []byte("/ilink/ilinkapp/mm/ilinkgeta8key")

func (r WebOAuthRequest) authorizationURL(fragment bool) string {
	query := url.Values{
		"appid": {r.AppID}, "redirect_uri": {r.RedirectURI},
		"response_type": {"code"}, "scope": {r.Scope}, "state": {r.State},
	}
	value := "https://open.weixin.qq.com/connect/oauth2/authorize?" + query.Encode()
	if fragment {
		value += "#wechat_redirect"
	}
	return value
}

// This layout follows the upstream independently verified A8Key byte vector.
func buildWebA8KeyRequest(base []byte, target string) []byte {
	out := pbLen(1, base)
	out = append(out, pbVar(2, 2)...)
	for _, number := range []int{4, 5, 6} {
		out = append(out, pbLen(number, pbLen(1, nil))...)
	}
	out = append(out, pbLen(7, pbLen(1, []byte(target)))...)
	for _, pair := range [][2]uint64{{9, 0}, {10, 1}, {14, 2}, {15, 100}} {
		out = append(out, pbVar(int(pair[0]), pair[1])...)
	}
	// pbLen/pbVar encode single-byte tags; these fields use two-byte tags.
	out = append(out, 0x80, 0x01, 0, 0x8a, 0x01, 4)
	out = append(out, []byte("WIFI")...)
	return append(out, 0x90, 0x01, 0, 0x98, 0x01, 0)
}

func (r WebOAuthRequest) parseA8KeyReply(raw []byte) (string, error) {
	fields, err := strictOAuthFields(raw)
	if err != nil {
		return "", err
	}
	base, ok := fields[1].([]byte)
	if !ok {
		return "", errors.New("A8Key response lacks explicit status")
	}
	statusFields, err := strictOAuthFields(base)
	if err != nil {
		return "", errors.New("A8Key response has invalid status")
	}
	status, ok := statusFields[1].(int64)
	if !ok {
		return "", errors.New("A8Key response lacks explicit status")
	}
	status = int64(int32(status))
	if status != 0 {
		reason, _ := statusFields[2].([]byte)
		return "", &WebA8KeyResponseError{Diagnostic: &LoginResponseError{
			InnerStatus: &status, Shape: responseShape(fields), Reason: safeErrorText(reason),
		}}
	}
	fullURL, ok := fields[2].([]byte)
	if !ok || len(fullURL) == 0 || len(fullURL) > 16384 {
		return "", errors.New("A8Key response lacks authorization URL")
	}
	target, err := url.Parse(string(fullURL))
	if err != nil || target.Scheme != "https" || target.Host != "open.weixin.qq.com" ||
		target.Path != "/connect/oauth2/authorize" || target.User != nil || target.Fragment != "" {
		return "", errors.New("A8Key authorization URL target mismatch")
	}
	query, err := url.ParseQuery(target.RawQuery)
	if err != nil {
		return "", errors.New("A8Key authorization URL query invalid")
	}
	for key, want := range map[string]string{
		"appid": r.AppID, "redirect_uri": r.RedirectURI,
		"response_type": "code", "scope": r.Scope, "state": r.State,
	} {
		if len(query[key]) != 1 || query.Get(key) != want {
			return "", errors.New("A8Key authorization URL parameters mismatch")
		}
	}
	return string(fullURL), nil
}

type WebA8KeyResponseError struct{ Diagnostic *LoginResponseError }

func (e *WebA8KeyResponseError) Error() string { return "A8Key business rejected" }
func (e *WebA8KeyResponseError) Unwrap() error { return e.Diagnostic }
