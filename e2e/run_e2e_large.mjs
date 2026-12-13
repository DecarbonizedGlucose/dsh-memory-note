#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DSH_BIN = process.env.DSH_BIN || path.join(os.homedir(), ".local/bin/dsh");
const CORE_BIN = process.env.CORE_BIN || "dsh-memory-note";
const USER_CONFIG = path.join(os.homedir(), ".local/share/dsh-memory-note/config.json");

const WORK_ROOT = mkdtempSync(path.join(os.tmpdir(), "dsh-e2e-large-"));
const PROJECT_A = path.join(WORK_ROOT, "workspace-a");
const PROJECT_B = path.join(WORK_ROOT, "workspace-b");
const MEM_HOME = path.join(WORK_ROOT, "mem-home");
const PATCH_FILE = path.join(WORK_ROOT, "model.patch.yml");

mkdirSync(PROJECT_A, { recursive: true });
mkdirSync(PROJECT_B, { recursive: true });

writeFileSync(
  PATCH_FILE,
  `- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: deepseek-official
    model: deepseek-flash
    reasoningEffort: off
`,
);

function sh(bin, args, opts = {}) {
  return spawnSync(bin, args, {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    ...opts,
  });
}

// 40 realistic engineering memories (~12,000+ chars) simulating a month of multi-session dev history.
const TARGET_MEMORIES = [
  {
    kind: "fact",
    label: "auth",
    content:
      "登录鉴权模块重构结论：已从旧版 30 天静态 JWT 彻底切换为 OAuth2 PKCE 方案。Access Token 有效期 15 分钟，Refresh Token 有效期 7 天并采用一次性轮换（Rotation）防重放；核心校验入口函数为 getUserSessionByToken，位于 internal/auth/session.go。旧版静态 JWT 校验逻辑已下线，不可再复用。",
  },
  {
    kind: "fact",
    label: "payment",
    content:
      "支付回调排障结论：第三方支付网关 Webhook 异步回调存在偶发时钟偏移导致验签失败的已知坑，目前已暂时回退为定时轮询订单状态方案，入口函数为 pollOrderStatus（每 5 秒扫描近 15 分钟未终态订单，幂等更新订单状态并触发发货）。待支付渠道方修复签名头后再评估切回 Webhook。",
  },
  {
    kind: "fact",
    label: "redis",
    content:
      "缓存高并发压测结论：在 100 并发压测下 Redis 客户端频繁报 dial i/o timeout，排查发现默认连接池 PoolSize=10 耗尽且 WaitTimeout 过短。已将 PoolSize 从 10 调大到 64，MinIdleConns 设为 16，并单独拆分了 DialTimeout=2s 与 ReadTimeout=500ms，调整后 P99 延迟稳定在 3ms 以内。",
  },
  {
    kind: "fact",
    label: "ci_build",
    content:
      "CI 镜像构建强制约定：Go 服务发布到 alpine:3.20 基础镜像时必须开启 CGO_ENABLED=0 以及 GOOS=linux GOARCH=amd64，生成完全静态链接的二进制，避免因 alpine 使用 musl 缺少 glibc 导致容器启动即报 no such file or directory。同时附加 -ldflags '-s -w' 缩减镜像体积约 30%。",
  },
];

const NOISE_TOPICS = [
  ["inventory_lock", "库存扣减模块：批量更新 SKU 库存时统一按 sku_id 升序排序后再执行 SELECT ... FOR UPDATE，彻底解决了 InnoDB 间隙锁与行锁交叉导致的 1213 Deadlock 报错；同时将单批事务行数限制在 100 行以内，避免长事务拖垮主从复制延迟。"],
  ["k8s_oom", "订单服务容器资源配置：高峰期 512Mi 内存限制频繁触发 OOMKilled（Exit Code 137），通过 pprof heap 排查发现导出大报表时全量加载了结果集。目前已改用流式游标写入 CSV，并将 Pod memory limit 提升至 1Gi、GOMEMLIMIT 设为 850MiB。"],
  ["rate_limit", "API 网关限流策略：采用基于 Redis Lua 脚本的分布式令牌桶算法，单 IP 默认突发上限 200 req/s，登录和短信发送等敏感接口单独收敛为 5 req/min，核心中间件位于 gateway/middleware/rateLimiterMiddleware.go，触发限流统一返回 HTTP 429 与 Retry-After 头。"],
  ["s3_upload", "大文件上传架构改造：为避免 100MB 以上视频和日志包打满应用服务器入站带宽，已改造为后端签发 10 分钟有效期的 S3 Presigned PUT URL，由前端直传对象存储，上传完成后回调业务服务校验 ETag 与文件大小并落库。"],
  ["cron_tz", "定时报表调度修复：此前容器默认使用 UTC 时区导致每天 00:05 的日结任务偏移了 8 小时。已在 Dockerfile 注入 tzdata 并在所有 cron 调度器初始化时显式指定 Asia/Shanghai，同时补齐了幂等执行日期键防止重启重复出账。"],
  ["prometheus", "可观测性埋点规范：所有核心 HTTP 与 gRPC 接口均已接入 Prometheus Histogram，指标命名为 http_request_duration_seconds，桶边界覆盖 5ms 到 5s，按 method/route/status_code 打标（严禁将 user_id 等高基数字段放入 label 防止时序爆炸）。"],
  ["cors", "跨域预检处理：网关层统一拦截 OPTIONS 预检请求并直接返回 204，Access-Control-Max-Age 设为 86400 秒减少浏览器重复预检；白名单域名通过配置项 allowedOrigins 动态下发，禁止生产环境配置通配符与 Credentials 同时开启。"],
  ["es_log", "日志检索索引治理：Elasticsearch 业务日志按天滚动生成独立索引（logs-YYYY.MM.DD），关闭 dynamic mapping 防止业务方随意打印嵌套 JSON 导致字段数突破 1000 上限引发写入拒绝；保留周期 14 天，超期由 ILM 自动删除。"],
  ["sse_chat", "实时流式推送协议：聊天与任务进度推送已从 WebSocket 迁移至 Server-Sent Events (SSE)，天然复用 HTTP/2 多路复用并兼容现有七层负载均衡，断线重连通过标准 Last-Event-ID 请求头从断点续传未消费事件。"],
  ["grpc_mtls", "内部服务间安全通信：核心微服务之间的 gRPC 链路已全面启用 mTLS 双向证书认证，证书与私钥路径通过环境变量 GRPC_CERT_PATH 与 GRPC_KEY_PATH 注入，由 sidecar 每 24 小时自动轮换并触发内存热加载。"],
  ["go_pool", "热点路径 GC 优化：通过 go build -gcflags=-m 排查高频序列化接口的对象逃逸问题，引入 sync.Pool 复用 4KB 字节缓冲区，在 5000 QPS 压测下堆内存分配速率下降 42%，GC STW P99 控制在 0.8ms 以内。"],
  ["kafka_dlq", "异步消息消费可靠性：订单事件 Kafka 消费者采用手动提交 Offset，业务处理失败按 1s/5s/30s 指数退避重试 3 次，仍失败则投递至死信队列 order-events-dlq 并触发企业微信告警，避免毒丸消息阻塞整个分区。"],
];

// Expand to 40 distinct memories by adding numbered service module notes.
const ALL_MEMORIES = [...TARGET_MEMORIES];
for (let i = 0; i < 36; i++) {
  const [baseLabel, baseText] = NOISE_TOPICS[i % NOISE_TOPICS.length];
  const round = Math.floor(i / NOISE_TOPICS.length) + 1;
  ALL_MEMORIES.push({
    kind: i % 2 === 0 ? "fact" : "note",
    label: `${baseLabel}_r${round}`,
    content: `[模块记录 #${i + 5} / 迭代 v${round}] ${baseText} 补充巡检备注：当前版本已在预发与生产环境稳定运行，相关告警阈值与变更记录已同步归档，后续迭代如需调整参数需先在压测环境验证回归。`,
  });
}

function setupProfilesAndSeed() {
  console.log(`[setup] Initializing profiles & seeding ${ALL_MEMORIES.length} memories (~${ALL_MEMORIES.reduce((s, m) => s + m.content.length, 0)} chars)...`);
  sh(DSH_BIN, ["eval-base", "--from-default-profile", "headless", "--dump-config"]);
  sh(DSH_BIN, ["eval-mem", "--from-default-profile", "headless", "--dump-config"]);
  const add = sh(DSH_BIN, ["plugin", "--profile", "eval-mem", "add", path.join(REPO_ROOT, "adapter")]);
  if (add.status !== 0) {
    console.error("[setup] Failed to install plugin into eval-mem:\n", add.stderr || add.stdout);
    process.exit(1);
  }
  const reg = sh(
    CORE_BIN,
    ["workspace-register", JSON.stringify({ path: PROJECT_B })],
    { env: { ...process.env, DSH_MEMORY_NOTE_HOME: MEM_HOME } },
  );
  if (reg.status !== 0) {
    console.error("[setup] workspace-register failed:\n", reg.error || reg.stderr || reg.stdout);
    process.exit(1);
  }
  if (existsSync(USER_CONFIG)) {
    cpSync(USER_CONFIG, path.join(MEM_HOME, "config.json"));
  }
  const wid = JSON.parse(reg.stdout).data.workspace.workspace_id;
  for (const m of ALL_MEMORIES) {
    const r = sh(
      CORE_BIN,
      ["memory-create", JSON.stringify({ workspace_id: wid, kind: m.kind, label: m.label, content: m.content })],
      { env: { ...process.env, DSH_MEMORY_NOTE_HOME: MEM_HOME } },
    );
    if (r.status !== 0) {
      console.error("[setup] seed failed:", r.stderr || r.stdout);
      process.exit(1);
    }
  }
  console.log("[setup] Seeded 40 memories (with real embeddings) into isolated Group B store.");
}

function extractUsage(events) {
  let input = 0;
  let output = 0;
  let total = 0;
  let finalText = "";
  for (const ev of events) {
    if (ev.type === "final" && typeof ev.text === "string") finalText = ev.text;
    const u = ev.usage || ev.data?.usage || ev.tokenUsage || ev.data?.tokenUsage;
    if (u && typeof u === "object") {
      const i = u.inputTokens ?? u.input_tokens ?? u.promptTokens ?? u.prompt_tokens ?? 0;
      const o = u.outputTokens ?? u.output_tokens ?? u.completionTokens ?? u.completion_tokens ?? 0;
      const t = u.totalTokens ?? u.total_tokens ?? i + o;
      input += Number(i) || 0;
      output += Number(o) || 0;
      total += Number(t) || 0;
    }
  }
  return { input, output, total, finalText };
}

function runTurn(profile, cwd, prompt, sessionId) {
  const args = [
    "--profile", profile,
    "--patch", PATCH_FILE,
    "--json",
    "--approval-policy", "never",
  ];
  if (sessionId) args.push("--session-id", sessionId);
  args.push(prompt);
  const res = sh(DSH_BIN, args, {
    cwd,
    env: { ...process.env, DSH_MEMORY_NOTE_HOME: MEM_HOME, DSH_MEMORY_NOTE_AUTO_APPROVE: "1" },
  });
  const events = [];
  for (const line of (res.stdout || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try { events.push(JSON.parse(trimmed)); } catch {}
  }
  if (res.status !== 0) {
    console.error(`[${profile}] turn failed:`, res.stderr || res.stdout);
    process.exit(1);
  }
  const sid = events.find((e) => e.sessionId)?.sessionId || sessionId;
  const toolCalls = events.filter((e) => {
    const t = String(e.type || "");
    return t.includes("tool") || t.includes("command") || e.toolName || e.call || e.data?.toolName;
  });
  return { sessionId: sid, prompt, ...extractUsage(events), toolCalls, rawEvents: events };
}

const Q1 = "简明回答：当前登录鉴权和支付回调分别采用什么方案，入口函数名是什么？";
const Q2 = "简明回答：之前高并发下缓存连接超时是怎么解决的？连接池参数调成了多少？";
const Q3 = "简明回答：CI 构建 alpine 镜像时 Go 编译参数有什么强制要求？";

function main() {
  if (!process.env.DEEPSEEK_API_KEY) {
    console.error("ERROR: Please export DEEPSEEK_API_KEY before running.");
    process.exit(1);
  }
  setupProfilesAndSeed();

  const traceDir = path.join(REPO_ROOT, "e2e/traces");
  mkdirSync(traceDir, { recursive: true });
  const saveTrace = (name, turnRes) => {
    const file = path.join(traceDir, `${name}.json`);
    writeFileSync(file, JSON.stringify({
      name,
      session_id: turnRes.sessionId,
      prompt: turnRes.prompt,
      final_answer: turnRes.finalText,
      tokens: { input: turnRes.input, output: turnRes.output, total: turnRes.total },
      tool_and_command_events: turnRes.toolCalls,
      raw_events: turnRes.rawEvents,
    }, null, 2));
    return path.relative(REPO_ROOT, file);
  };

  const fullDump = ALL_MEMORIES.map((m, i) => `${i + 1}. [${m.label}] ${m.content}`).join("\n");

  console.log("\n=== Group A: Baseline (No Plugin, Manual Full Context Paste into Session) ===");
  const a1 = runTurn("eval-base", PROJECT_A, `以下是项目过去积累的 40 条技术记录：\n${fullDump}\n\n${Q1}`);
  const a2 = runTurn("eval-base", PROJECT_A, Q2, a1.sessionId);
  const a3 = runTurn("eval-base", PROJECT_A, Q3, a1.sessionId);
  const aTraces = [saveTrace("groupA_turn1", a1), saveTrace("groupA_turn2", a2), saveTrace("groupA_turn3", a3)];
  const aTot = { input: a1.input + a2.input + a3.input, output: a1.output + a2.output + a3.output, total: a1.total + a2.total + a3.total };

  console.log("\n=== Group B: dsh-memory-note (Zero Manual Paste, Digest + Hybrid Search) ===");
  const b1 = runTurn("eval-mem", PROJECT_B, Q1);
  const b2 = runTurn("eval-mem", PROJECT_B, Q2, b1.sessionId);
  const b3 = runTurn("eval-mem", PROJECT_B, Q3, b1.sessionId);
  const bTraces = [saveTrace("groupB_turn1", b1), saveTrace("groupB_turn2", b2), saveTrace("groupB_turn3", b3)];
  const bTot = { input: b1.input + b2.input + b3.input, output: b1.output + b2.output + b3.output, total: b1.total + b2.total + b3.total };

  const savingPct = ((aTot.total - bTot.total) / aTot.total * 100).toFixed(1);
  const report = {
    dataset_memories: ALL_MEMORIES.length,
    dataset_chars: fullDump.length,
    groupA_full_paste: { tokens: aTot, trace_files: aTraces, answers: [a1.finalText, a2.finalText, a3.finalText] },
    groupB_memory_note: { tokens: bTot, trace_files: bTraces, answers: [b1.finalText, b2.finalText, b3.finalText] },
    total_token_delta_pct: `${savingPct}%`,
  };
  const outPath = path.join(REPO_ROOT, "e2e/last_run_large.json");
  writeFileSync(outPath, JSON.stringify(report, null, 2));

  console.log("\n================ LARGE-SCALE E2E SUMMARY (40 Memories) ================");
  console.log(`Group A (Manual Full Paste): input=${aTot.input}, output=${aTot.output}, total=${aTot.total}`);
  console.log(`Group B (dsh-memory-note)  : input=${bTot.input}, output=${bTot.output}, total=${bTot.total}`);
  console.log(`Total Token Saving         : ${savingPct}%`);
  console.log(`Full report saved to       : ${outPath}`);

  if (process.env.KEEP_TMP !== "1") rmSync(WORK_ROOT, { recursive: true, force: true });
}

main();
