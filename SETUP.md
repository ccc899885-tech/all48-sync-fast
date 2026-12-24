# all48-sync-fast

高频拨号域：礼物快扫 / 公演对账 / 直播 SSE（worker 每 1~2 分钟拨）

## 工作流
- gift-fast.yml
- perf-hot.yml
- live-sse.yml

## 需要的 Actions secrets
- GITHUB_TOKEN
- INGEST_TOKEN
- LV_TOKEN
- POCKET48_TOKEN
- SCRAPE_PROXY

## 需要的 Actions variables
- PERF_PAGE_ANCHOR
- SITE_URL
- WORKER_URL

## 建仓并推送
```bash
cd all48-sync-fast
git init -b main
git add . && git commit -m 'init split repo'
git remote add origin https://github.com/ccc899885-tech/all48-sync-fast.git
git push -u origin main
```
