// Command bridge-sim serves IMAP using gluon, the engine inside Proton Mail Bridge, on top of
// an in-memory account that follows the rules of Bridge's own connector. Test use only.
//
// It prints "<port>" once ready, and exits when stdin closes.
package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/ProtonMail/gluon"
	"github.com/ProtonMail/gluon/connector"
	"github.com/ProtonMail/gluon/imap"
)

const (
	username = "me@proton.test"
	password = "bridge-password"
)

var mailboxes = []string{"Drafts", "Sent", "Starred", "Archive", "Spam", "Trash", "All Mail", "Folders/Work", "Labels/Receipts"}

// account adds the behaviour of proton-bridge/internal/services/imapservice/connector.go.
type account struct{ *connector.Dummy }

func isFolder(id imap.MailboxID) bool {
	return id != "All Mail" && id != "Starred" && !strings.HasPrefix(string(id), "Labels/")
}

func (a account) AddMessagesToMailbox(ctx context.Context, w connector.IMAPStateWrite, ids []imap.MessageID, to imap.MailboxID) error {
	if to == "All Mail" {
		return connector.ErrOperationNotAllowed
	}
	if err := a.Dummy.AddMessagesToMailbox(ctx, w, ids, to); err != nil {
		return err
	}
	// The Proton API keeps a message in exactly one folder.
	if isFolder(to) {
		for _, id := range ids {
			for _, from := range append([]string{"0"}, mailboxes...) {
				if mbox := imap.MailboxID(from); mbox != to && isFolder(mbox) {
					if err := a.MessageRemoved(id, mbox); err != nil {
						return err
					}
				}
			}
		}
	}
	return nil
}

func (a account) MoveMessages(ctx context.Context, w connector.IMAPStateWrite, ids []imap.MessageID, from, to imap.MailboxID) (bool, error) {
	if from == "All Mail" || to == "All Mail" {
		return false, connector.ErrOperationNotAllowed
	}
	return a.Dummy.MoveMessages(ctx, w, ids, from, to)
}

func must[T any](value T, err error) T {
	check(err)
	return value
}

func check(err error) {
	if err != nil {
		log.Fatal(err)
	}
}

func certificate(certPath string) tls.Certificate {
	key := must(ecdsa.GenerateKey(elliptic.P256(), rand.Reader))
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "127.0.0.1"},
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1")},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
	}
	der := must(x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key))
	check(os.WriteFile(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600))
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

func main() {
	if len(os.Args) != 2 {
		log.Fatal("usage: bridge-sim <dir containing *.eml, first file named is synced first>")
	}
	ctx, dir := context.Background(), os.Args[1]

	server := must(gluon.New(
		gluon.WithTLS(&tls.Config{Certificates: []tls.Certificate{certificate(filepath.Join(dir, "cert.pem"))}, MinVersion: tls.VersionTLS12}),
		gluon.WithDataDir(filepath.Join(dir, "data")),
		gluon.WithDatabaseDir(filepath.Join(dir, "db")),
		gluon.WithDelimiter("/"),
	))

	flags := imap.NewFlagSet(imap.FlagSeen, imap.FlagFlagged, imap.FlagDeleted)
	dummy := connector.NewDummy([]string{username}, []byte(password), 10*time.Millisecond, flags, flags, imap.NewFlagSet())
	must(server.AddUser(ctx, account{dummy}, []byte(password)))
	check(dummy.Sync(ctx))

	for _, name := range mailboxes {
		check(dummy.MailboxCreated(imap.Mailbox{
			ID: imap.MailboxID(name), Name: strings.Split(name, "/"),
			Flags: flags, PermanentFlags: flags, Attributes: imap.NewFlagSet(),
		}))
	}
	dummy.Flush()

	for _, path := range must(filepath.Glob(filepath.Join(dir, "*.eml"))) {
		literal := must(os.ReadFile(path))
		header, _, _ := strings.Cut(string(literal), "\r\n\r\n")
		var date time.Time
		in := []imap.MailboxID{"0", "All Mail"}
		for _, line := range strings.Split(header, "\r\n") {
			if value, ok := strings.CutPrefix(line, "Date: "); ok {
				date = must(time.Parse(time.RFC1123Z, value))
			}
			if value, ok := strings.CutPrefix(line, "X-Test-Label: "); ok {
				in = append(in, imap.MailboxID(value))
			}
		}
		id := imap.MessageID(filepath.Base(path))
		check(dummy.MessageCreated(imap.Message{ID: id, Flags: imap.NewFlagSet(), Date: date}, literal, in))
		dummy.Flush()
	}

	listener := must(net.Listen("tcp", "127.0.0.1:0"))
	check(server.Serve(ctx, listener))
	fmt.Println(listener.Addr().(*net.TCPAddr).Port)

	must(io.Copy(io.Discard, os.Stdin))
}
