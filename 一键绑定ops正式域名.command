#!/bin/zsh
cd "$(dirname "$0")"
cp tools/CNAME.ops CNAME
git add CNAME
git commit -m "Enable custom domain ops.luxeach.com after DNSPod MFA" || true
git push origin main
gh api -X PUT repos/jaosnxu/luxeach-ops/pages -f "cname=ops.luxeach.com"
echo "已绑定 ops.luxeach.com，等待 GitHub 自动签发 HTTPS 证书（约 1-3 分钟）"
