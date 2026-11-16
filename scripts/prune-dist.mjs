/**
 * 构建产物收尾（`pnpm build` 的最后一步，`tauri build` 的 beforeBuildCommand 也会跑到）：
 *
 * 1. 只保留 public/petskins/index.json 里索引过的皮肤包。
 *    本地为了测试常把 hiyori / panda 之类大体积素材放在 public/petskins/ 下（已被
 *    .gitignore 忽略），但 Vite 会把 public 整目录拷进 dist —— 安装包会白背十几 MB，
 *    连"不入库的版权素材"一起分发。这里按索引清掉未登记目录。
 * 2. 检查说话声库 public/speech/ 是否在：它是本地生成的大文件（12MB+），不入库。
 *    缺失时给出可见告警（运行时 speech.ts 会静默回退合成拟声，用户只会觉得声音变了）。
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const publicDir = join(root, 'public');
const distDir = join(root, 'dist');

const dirSize = (p) => {
  let total = 0;
  for (const name of readdirSync(p)) {
    const full = join(p, name);
    const st = statSync(full);
    total += st.isDirectory() ? dirSize(full) : st.size;
  }
  return total;
};
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)}MB`;

if (!existsSync(distDir)) {
  console.warn('[prune-dist] 未找到 dist/，跳过（构建本身可能已失败）。');
  process.exit(0);
}

// ---------- 1. 皮肤包：只留索引里登记过的 ----------
const packsDir = join(distDir, 'petskins');
if (existsSync(packsDir)) {
  let allowed = new Set();
  try {
    const index = JSON.parse(readFileSync(join(publicDir, 'petskins', 'index.json'), 'utf8'));
    allowed = new Set((index.packs ?? []).map((p) => p.dir).filter(Boolean));
  } catch (e) {
    console.warn(`[prune-dist] 读取 petskins/index.json 失败，跳过皮肤包裁剪：${e}`);
  }
  if (allowed.size > 0) {
    let freed = 0;
    for (const name of readdirSync(packsDir)) {
      const full = join(packsDir, name);
      if (!statSync(full).isDirectory() || allowed.has(name)) continue;
      const size = dirSize(full);
      rmSync(full, { recursive: true, force: true });
      freed += size;
      console.log(`[prune-dist] 移除未索引皮肤包 petskins/${name}（${mb(size)}）`);
    }
    if (freed > 0) console.log(`[prune-dist] 皮肤包裁剪共省下 ${mb(freed)}`);
  }
}

// ---------- 2. 说话声库：缺失时明确告警 ----------
const speechFiles = ['bank.f32', 'bank.json', 'readings.json'];
const missing = speechFiles.filter((f) => !existsSync(join(publicDir, 'speech', f)));
if (missing.length) {
  console.warn(
    `[prune-dist] public/speech/ 缺少 ${missing.join('、')}：` +
      '构建产物不含「动森说话声」库，点击/闲聊的拟声会回退为合成音（功能可用，音色不同）。',
  );
} else {
  console.log('[prune-dist] 说话声库已打包（public/speech/）');
}

console.log(`[prune-dist] dist 总大小 ${mb(dirSize(distDir))}`);
