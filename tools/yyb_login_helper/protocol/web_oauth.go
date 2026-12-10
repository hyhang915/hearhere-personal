package protocol

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
)

const webOAuthCommand = 1254

var webOAuthPath = []byte("/cgi-bin/mmbiz-bin/oauth_authorize")

// WebOAuthRequest is separate from the mini-program wx.login request.
type WebOAuthRequest struct {
	AppID       string
	RedirectURI string
	Scope       string
	State       string
}

// AuthorizationAttemptError prevents replay after a one-time code may be issued.
type AuthorizationAttemptError struct{ Err error }

func (e *AuthorizationAttemptError) Error() string { return e.Err.Error() }
func (e *AuthorizationAttemptError) Unwrap() error { return e.Err }

func (r WebOAuthRequest) validate() error {
	target, err := url.Parse(r.RedirectURI)
	if err != nil || target.Scheme != "https" || target.Host == "" ||
		target.User != nil || target.Fragment != "" ||
		len(r.AppID) != 18 || !strings.HasPrefix(r.AppID, "wx") ||
		r.State == "" || len(r.State) > 128 || strings.ContainsAny(r.State, "\r\n") {
		return errors.New("invalid web OAuth request")
	}
	if r.Scope != "snsapi_base" && r.Scope != "snsapi_userinfo" {
		return errors.New("invalid web OAuth scope")
	}
	if target.Query().Has("code") || target.Query().Has("state") {
		return errors.New("web OAuth callback already contains authorization fields")
	}
	return nil
}

func (r WebOAuthRequest) payload() []byte {
	authorizeURL := r.authorizationURL(true)
	base := append(pbLen(1, nil), pbVar(2, 0)...)
	base = append(base, pbLen(3, nil)...)
	base = append(base, pbVar(4, 0)...)
	base = append(base, pbLen(5, []byte("Windows"))...)
	base = append(base, pbVar(6, 0)...)
	body := append(pbLen(1, base), pbLen(2, []byte(authorizeURL))...)
	body = append(body, pbLen(3, nil)...)
	return append(body, pbVar(4, 4)...)
}

func (r WebOAuthRequest) callbackCode(location string) (string, error) {
	got, err := url.Parse(location)
	if err != nil {
		return "", errors.New("invalid web OAuth callback")
	}
	want, _ := url.Parse(r.RedirectURI)
	if got.Scheme != want.Scheme || got.Host != want.Host || got.Path != want.Path ||
		got.RawPath != want.RawPath || got.User != nil || got.Fragment != "" {
		return "", errors.New("web OAuth callback target mismatch")
	}
	query, err := url.ParseQuery(got.RawQuery)
	if err != nil || len(query["code"]) != 1 || query.Get("code") == "" ||
		len(query["state"]) != 1 || query.Get("state") != r.State {
		return "", errors.New("web OAuth callback code or state mismatch")
	}
	expected := want.Query()
	for key, values := range query {
		if key == "code" || key == "state" {
			continue
		}
		if len(values) != len(expected[key]) || strings.Join(values, "\x00") != strings.Join(expected[key], "\x00") {
			return "", errors.New("web OAuth callback query mismatch")
		}
	}
	for key, values := range expected {
		if len(query[key]) != len(values) || strings.Join(query[key], "\x00") != strings.Join(values, "\x00") {
			return "", errors.New("web OAuth callback query mismatch")
		}
	}
	return query.Get("code"), nil
}

func strictOAuthFields(raw []byte) (map[int]any, error) {
	fields := map[int]any{}
	for offset := 0; offset < len(raw); {
		tag, next, err := readVarint(raw, offset)
		if err != nil || tag>>3 == 0 {
			return nil, errors.New("invalid web OAuth response tag")
		}
		offset = next
		number := int(tag >> 3)
		if _, exists := fields[number]; exists {
			return nil, errors.New("duplicate web OAuth response field")
		}
		switch tag & 7 {
		case 0:
			value, next, err := readVarint(raw, offset)
			if err != nil {
				return nil, err
			}
			fields[number], offset = int64(value), next
		case 2:
			size, next, err := readVarint(raw, offset)
			if err != nil || size > uint64(len(raw)-next) {
				return nil, errors.New("truncated web OAuth response")
			}
			fields[number], offset = raw[next:next+int(size)], next+int(size)
		default:
			return nil, errors.New("unsupported web OAuth response field")
		}
	}
	return fields, nil
}

func (r WebOAuthRequest) parseReply(raw []byte, depth int) (string, error) {
	if depth > 8 {
		return "", errors.New("web OAuth response nesting limit")
	}
	fields, err := strictOAuthFields(raw)
	if err != nil {
		return "", err
	}
	var status *int64
	var reason string
	if base, ok := fields[1].([]byte); ok {
		if parsed, err := strictOAuthFields(base); err == nil {
			if value, ok := parsed[1].(int64); ok {
				value = int64(int32(value))
				status = &value
			}
			if message, ok := parsed[2].([]byte); ok {
				reason = safeErrorText(message)
			}
		}
	}
	if status != nil && *status != 0 {
		return "", &WebOAuthResponseError{Diagnostic: &LoginResponseError{
			InnerStatus: status, Shape: responseShape(fields), Reason: reason,
		}}
	}
	if location, ok := fields[6].([]byte); ok &&
		(strings.HasPrefix(string(location), "https://") || strings.HasPrefix(string(location), "http://")) {
		if status == nil {
			return "", errors.New("web OAuth response lacks explicit success status")
		}
		return r.callbackCode(string(location))
	}
	for number := 1; number <= 32; number++ {
		if child, ok := fields[number].([]byte); ok {
			code, err := r.parseReply(child, depth+1)
			var rejected *WebOAuthResponseError
			if err == nil || errors.As(err, &rejected) {
				return code, err
			}
		}
	}
	return "", fmt.Errorf("web OAuth callback absent")
}

type WebOAuthResponseError struct{ Diagnostic *LoginResponseError }

func (e *WebOAuthResponseError) Error() string { return "web OAuth business rejected" }
func (e *WebOAuthResponseError) Unwrap() error { return e.Diagnostic }
