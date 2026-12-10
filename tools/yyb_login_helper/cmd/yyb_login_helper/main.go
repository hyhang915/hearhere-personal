// Derived from the Easy_Cidaren workspace helper; see THIRD_PARTY_NOTICES.md.
// Modified 2026-12-11: accept only the mini-program login operation.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"time"

	"easy_cidaren_yyb_login_helper/protocol"
)

type request struct {
	LoginBuffer string `json:"login_buffer"`
	AppID       string `json:"app_id"`
}

type response struct {
	Code       string                       `json:"code,omitempty"`
	Error      string                       `json:"error,omitempty"`
	Diagnostic *protocol.LoginResponseError `json:"diagnostic,omitempty"`
}

func main() {
	var in request
	decoder := json.NewDecoder(io.LimitReader(bufio.NewReader(os.Stdin), 1<<20))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&in); err != nil {
		write(response{Error: "invalid request"})
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Second)
	defer cancel()
	code, err := protocol.GetMiniProgramCode(ctx, in.LoginBuffer, in.AppID)
	if err != nil {
		var diagnostic *protocol.LoginResponseError
		errors.As(err, &diagnostic)
		write(response{Error: "login helper failed", Diagnostic: diagnostic})
		return
	}
	write(response{Code: code})
}

func write(v response) {
	_ = json.NewEncoder(os.Stdout).Encode(v)
}
