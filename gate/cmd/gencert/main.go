// gencert —— 生成本地开发用的自签证书对（WSS 必配，见 gate/cmd/gate/main.go 的监听注释）。
//
// 生产环境的证书来自云厂商 SSL 证书服务（PEM 下发、路径写进配置），**不要**用本命令的产物上生产：
// 自签证书客户端会拒绝（除非显式跳过校验），它只服务于本地开发与 e2e 测试。
//
// 用法：
//
//	go run ./cmd/gencert -out /tmp/certs -cn localhost -days 365
//
// 产出 <out>/cert.pem 与 <out>/key.pem（0600），直接填进配置的
// listen.tls_cert_file / listen.tls_key_file。
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"flag"
	"fmt"
	"log"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"time"
)

func main() {
	out := flag.String("out", ".", "输出目录（不存在会创建）")
	cn := flag.String("cn", "localhost", "Common Name")
	days := flag.Int("days", 365, "有效期（天）")
	flag.Parse()

	if err := os.MkdirAll(*out, 0o755); err != nil {
		log.Fatalf("创建输出目录失败: %v", err)
	}

	// P-256：握手快、体积小，浏览器/Node/ws/Cocos 全都支持。
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		log.Fatalf("生成私钥失败: %v", err)
	}

	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	if err != nil {
		log.Fatalf("生成序列号失败: %v", err)
	}
	tpl := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: *cn},
		// 本地开发会从 127.0.0.1 / ::1 / localhost 三种写法连过来，全放进 SAN。
		DNSNames:              []string{*cn, "localhost"},
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")},
		NotBefore:             time.Now().Add(-time.Hour), // 容一点时钟偏差
		NotAfter:              time.Now().AddDate(0, 0, *days),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		log.Fatalf("签发证书失败: %v", err)
	}

	certPath := filepath.Join(*out, "cert.pem")
	keyPath := filepath.Join(*out, "key.pem")

	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	if err := os.WriteFile(certPath, certPEM, 0o644); err != nil {
		log.Fatalf("写证书失败: %v", err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		log.Fatalf("序列化私钥失败: %v", err)
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	if err := os.WriteFile(keyPath, keyPEM, 0o600); err != nil {
		log.Fatalf("写私钥失败: %v", err)
	}

	fmt.Printf("自签证书已生成（仅限本地开发/e2e，勿上生产）：\n  %s\n  %s\n", certPath, keyPath)
}
