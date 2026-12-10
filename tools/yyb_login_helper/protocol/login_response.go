package protocol

import (
	"fmt"
	"sort"
	"strings"
	"unicode"
)

// LoginResponseError retains only status codes and field sizes, never response data.
type LoginResponseError struct {
	Status      *int64 `json:"status,omitempty"`
	InnerStatus *int64 `json:"inner_status,omitempty"`
	Shape       string `json:"shape"`
	Reason      string `json:"reason,omitempty"`
}

func safeErrorText(raw []byte) string {
	allowed := "a an the is are was be this that for in on of to by and or has have with without can cannot not no yes ok fail failed failure error unknown invalid valid mismatch missing empty expired denied deny need needs required require permission permissions allowed allow support supported unsupported app appid app_id applet mini program miniprogram client server version old new login jslogin js_login code auth authorize authorization get request response field parameter parameters param params runtime user device check data environment scene flag sign signature verify verification access session token encrypt encrypted key sdk api wechat wx wxa desktop windows platform op platform_type login_type path url credential credentials timeout network system internal js third thirdparty third_party scope ticket openid application notsupport"
	words := strings.FieldsFunc(strings.ToLower(string(raw)), func(r rune) bool {
		return !unicode.IsLetter(r) && r != '_'
	})
	parts := make([]string, 0, min(len(words), 40))
	for _, word := range words {
		if strings.Contains(" "+allowed+" ", " "+word+" ") {
			parts = append(parts, word)
		} else {
			parts = append(parts, "[redacted]")
		}
		if len(parts) == 40 {
			break
		}
	}
	return strings.Join(parts, " ")
}

func (e *LoginResponseError) Error() string {
	return "wx.login returned empty code"
}

func responseStatus(value any) *int64 {
	if nested, ok := value.([]byte); ok {
		value = pbParse(nested)[1]
	}
	if status, ok := value.(int64); ok {
		status = int64(int32(status))
		return &status
	}
	return nil
}

func responseShape(fields map[int]any) string {
	keys := make([]int, 0, len(fields))
	for key := range fields {
		keys = append(keys, key)
	}
	sort.Ints(keys)
	parts := make([]string, 0, len(keys))
	for _, key := range keys {
		switch value := fields[key].(type) {
		case int64:
			parts = append(parts, fmt.Sprintf("%d:int", key))
		case []byte:
			parts = append(parts, fmt.Sprintf("%d:bytes(%d)", key, len(value)))
		}
		if len(parts) == 24 {
			break
		}
	}
	return strings.Join(parts, ",")
}

func emptyLoginResponse(resp []byte) error {
	fields := pbParse(resp)
	diagnostic := &LoginResponseError{
		Status: responseStatus(fields[1]),
		Shape:  responseShape(fields),
	}
	if nested, ok := fields[2].([]byte); ok {
		inner := pbParse(nested)
		diagnostic.InnerStatus = responseStatus(inner[1])
		diagnostic.Shape += ";2={" + responseShape(inner) + "}"
		if diagnostic.InnerStatus != nil && *diagnostic.InnerStatus != 0 {
			if base, ok := inner[1].([]byte); ok {
				if message, ok := pbParse(base)[2].([]byte); ok {
					diagnostic.Reason = safeErrorText(message)
				}
			}
			if message, ok := inner[2].([]byte); ok {
				diagnostic.Reason += "; " + safeErrorText(message)
			}
		}
	}
	return diagnostic
}
