import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const dist = join(root, 'dist')

await rm(dist, { recursive: true, force: true })
await mkdir(dist, { recursive: true })

for (const name of ['index.html', 'style.css', 'examples.js']) {
  await cp(join(root, name), join(dist, name))
}
await cp(join(root, 'src'), join(dist, 'src'), { recursive: true })
await mkdir(join(dist, 'fixtures'), { recursive: true })
await cp(join(root, 'fixtures', 'replay.json'), join(dist, 'fixtures', 'replay.json'))

const example = await readFile(join(root, 'config.example.js'), 'utf8')
await writeFile(join(dist, 'config.example.js'), example)
// 已填写的 config.js（不入库）优先，否则用空示例 → 回放模式
let local = example
try { local = await readFile(join(root, 'config.js'), 'utf8') } catch {}
await writeFile(join(dist, 'config.js'), local)
console.log(local === example ? '未找到 config.js：构建为回放模式' : '使用 config.js：构建为在线高德模式')

const secret = /securityJsCode\s*:\s*'[^']/
for (const name of ['index.html', 'config.example.js']) {
  const text = await readFile(join(dist, name), 'utf8')
  if (secret.test(text)) throw new Error(name + ' 里写进了安全密钥')
}

console.log('dist ready')
