// resume_token：断线重连的凭证。gate 签发、gate 验签——**无状态**：
// 旧会话可能已经不在内存里（gate 重启 / 换了台 gate），校验不能依赖它。
//
// 形态：`base64url(payload) + "." + base64url(HMAC-SHA256(secret, payload))`
// payload 是 `user\x00entity\x00exp(毫秒时间戳)`——不用 JSON，字段就三个，手撕更短。
//
// 密钥来自配置 `client.resume_secret`：多 gate 部署必须配同一个（token 是在 A 签的、
// 可能在 B 被验）。exp 的默认时长（`client.resume_ttl_s`）应 ≥ 2× 逻辑层的会话宽限期——
// token 只用于"宽限期内重连"的路由与放行，实体还在不在由逻辑层说了算。
package hub

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// SignResumeToken 给 (user, entity) 签一张 exp 到期的凭证。
func SignResumeToken(secret, user, entity string, ttl time.Duration) string {
	payload := fmt.Sprintf("%s\x00%s\x00%d", user, entity, time.Now().Add(ttl).UnixMilli())
	sig := hmac.New(sha256.New, []byte(secret))
	sig.Write([]byte(payload))
	return base64.RawURLEncoding.EncodeToString([]byte(payload)) + "." +
		base64.RawURLEncoding.EncodeToString(sig.Sum(nil))
}

// ParseResumeToken 验签并解出 (user, entity)。过期/伪造/形状不对都返回 ok=false。
func ParseResumeToken(secret, token string) (user, entity string, ok bool) {
	dot := strings.LastIndexByte(token, '.')
	if dot <= 0 {
		return "", "", false
	}
	payload, err := base64.RawURLEncoding.DecodeString(token[:dot])
	if err != nil {
		return "", "", false
	}
	sig, err := base64.RawURLEncoding.DecodeString(token[dot+1:])
	if err != nil {
		return "", "", false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(payload)
	if !hmac.Equal(sig, mac.Sum(nil)) {
		return "", "", false
	}
	parts := strings.Split(string(payload), "\x00")
	if len(parts) != 3 {
		return "", "", false
	}
	exp, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil || exp < time.Now().UnixMilli() {
		return "", "", false
	}
	return parts[0], parts[1], true
}
