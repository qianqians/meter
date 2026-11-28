package hub

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestResumeTokenRoundTrip(t *testing.T) {
	tok := SignResumeToken("s3cret", "u-1", "e-1", 30*time.Second)
	user, entity, ok := ParseResumeToken("s3cret", tok)
	if !ok || user != "u-1" || entity != "e-1" {
		t.Fatalf("round trip 失败: %v %v %v", ok, user, entity)
	}
}

func TestResumeTokenRejectsWrongSecret(t *testing.T) {
	tok := SignResumeToken("s3cret", "u-1", "e-1", 30*time.Second)
	if _, _, ok := ParseResumeToken("other", tok); ok {
		t.Fatal("密钥不对应该验不过")
	}
}

func TestResumeTokenRejectsTamperedPayload(t *testing.T) {
	tok := SignResumeToken("s3cret", "u-1", "e-1", 30*time.Second)
	// 篡改 payload 段（换成别的 user），签名保持原样
	dot := strings.LastIndexByte(tok, '.')
	payload, _ := base64.RawURLEncoding.DecodeString(tok[:dot])
	forged := base64.RawURLEncoding.EncodeToString(append([]byte("u-2\x00e-1\x00"), payload[len("u-1\x00e-1\x00"):]...))
	if _, _, ok := ParseResumeToken("s3cret", forged+tok[dot:]); ok {
		t.Fatal("篡改 payload 应该验不过")
	}
}

func TestResumeTokenRejectsExpired(t *testing.T) {
	// 手工构造一张过期的（SignResumeToken 只签未来的）
	payload := "u-1\x00e-1\x00" + strconv.FormatInt(time.Now().Add(-time.Second).UnixMilli(), 10)
	mac := hmac.New(sha256.New, []byte("s3cret"))
	mac.Write([]byte(payload))
	tok := base64.RawURLEncoding.EncodeToString([]byte(payload)) + "." +
		base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if _, _, ok := ParseResumeToken("s3cret", tok); ok {
		t.Fatal("过期 token 应该验不过")
	}
}

func TestResumeTokenRejectsGarbage(t *testing.T) {
	for _, tok := range []string{"", "x", "a.b", "!!!.???"} {
		if _, _, ok := ParseResumeToken("s3cret", tok); ok {
			t.Fatalf("垃圾输入 %q 不应该通过", tok)
		}
	}
}
