package protocol

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// GetMiniProgramCode performs the YYB PC-SDK login and calls wx.login for the
// requested mini-program. It intentionally keeps session state in memory: the
// caller owns the user/session boundary and only receives the one-time code.
func GetMiniProgramCode(ctx context.Context, loginBuffer, appID string) (string, error) {
	return getAuthorizationCode(ctx, loginBuffer, appID, nil, false)
}

func GetWebOAuthCode(ctx context.Context, loginBuffer string, request WebOAuthRequest) (string, error) {
	if err := request.validate(); err != nil {
		return "", err
	}
	return getAuthorizationCode(ctx, loginBuffer, request.AppID, &request, false)
}

func GetWebAuthorizationURL(ctx context.Context, loginBuffer string, request WebOAuthRequest) (string, error) {
	if err := request.validate(); err != nil {
		return "", err
	}
	return getAuthorizationCode(ctx, loginBuffer, request.AppID, &request, true)
}

func getAuthorizationCode(ctx context.Context, loginBuffer, appID string, webOAuth *WebOAuthRequest, a8key bool) (string, error) {
	if loginBuffer == "" || appID == "" {
		return "", fmt.Errorf("login_buffer and app_id are required")
	}
	targets, err := getLonglinkTargets(ctx, 30*time.Second, 30*time.Minute)
	if err != nil {
		return "", fmt.Errorf("HTTPDNS LongLink failed: %w", err)
	}
	targets = orderLonglinkTargets(targets, 6)
	var last error
	for _, target := range targets {
		code, attemptErr := getCodeOnTarget(ctx, target, loginBuffer, appID, webOAuth, a8key)
		if attemptErr == nil && code != "" {
			return code, nil
		}
		var rejection *LoginResponseError
		var sent *AuthorizationAttemptError
		if errors.As(attemptErr, &rejection) || errors.As(attemptErr, &sent) {
			return "", attemptErr
		}
		last = attemptErr
	}
	if last == nil {
		last = fmt.Errorf("no LongLink targets")
	}
	return "", fmt.Errorf("all LongLink candidates failed: %w", last)
}

func getCodeOnTarget(ctx context.Context, target Target, loginBuffer, appID string, webOAuth *WebOAuthRequest, a8key bool) (string, error) {
	mc, err := connectMmtls(ctx, target, 30*time.Second, "", false)
	if err != nil {
		return "", err
	}
	defer mc.close()

	meta, err := parseLoginBuffer(loginBuffer)
	if err != nil {
		return "", err
	}
	appDeviceID, err := randomAppDeviceID()
	if err != nil {
		return "", err
	}
	temp := &manualAuthTemp{}
	body, err := buildLoginBody(loginBuffer, meta.DeviceID, appDeviceID, temp)
	if err != nil {
		return "", err
	}
	if err = mc.sendApp(cmdManualAuth, body); err != nil {
		return "", err
	}
	response, err := mc.recvApp()
	if err != nil {
		return "", err
	}
	if response.Cmd != cmdManualAuth {
		return "", fmt.Errorf("manualauth failed: cmd=%d", response.Cmd)
	}
	mar, err := parseLoginResponse(response.Body, temp)
	if err != nil {
		return "", err
	}
	session, err := extractSession(mar)
	if err != nil {
		return "", err
	}
	session.DeviceID = meta.DeviceID
	session.HostAppID = meta.HostAppID
	psks, err := mc.extractPSKs()
	if err != nil {
		return "", err
	}
	psk, ok := pickAccessPSK(psks)
	if !ok {
		return "", fmt.Errorf("login finished but no access PSK was issued")
	}
	var plain []byte
	sessDevice := randomSessDevice()
	if webOAuth != nil {
		plain = buildJSAPIPlaintext(session.UIN, appID, webOAuthPath, webOAuthCommand, webOAuth.payload(), session.HostAppID, sessDevice)
	} else {
		plain = buildJSAPIPlaintext(session.UIN, appID, jsLoginURL, jsLoginCmdID, nil, session.HostAppID, sessDevice)
	}
	var envelope []byte
	if a8key {
		plain = buildWebA8KeyRequest(sessionInfo(uint32(session.UIN), windowsName, sessDevice), webOAuth.authorizationURL(false))
		envelope, err = buildRoutedPacket(session, plain, webA8KeyCommand, webA8KeyPath)
	} else {
		envelope, err = buildTransferPacket(session, plain)
	}
	if err != nil {
		return "", err
	}
	shortTargets := getShortlinkTargets(ctx, 8*time.Second, 30*time.Minute)
	if webOAuth != nil && len(shortTargets) > 1 {
		// Do not send a second authorization if the first reply is lost.
		shortTargets = shortTargets[:1]
	}
	code, resp, err := send0RTT(ctx, shortTargets, psk, session.RecvKey, envelope, 8*time.Second, "", false)
	if webOAuth != nil {
		if err != nil {
			return "", &AuthorizationAttemptError{Err: err}
		}
		var value string
		if a8key {
			value, err = webOAuth.parseA8KeyReply(resp)
		} else {
			value, err = webOAuth.parseReply(resp, 0)
		}
		if err != nil {
			return "", &AuthorizationAttemptError{Err: err}
		}
		return value, nil
	}
	if err != nil {
		return "", err
	}
	if len(code) == 0 {
		return "", emptyLoginResponse(resp)
	}
	return string(code), nil
}
