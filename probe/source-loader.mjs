/**
 * 探针专用的内存源码加载器,不写 lib、不执行 build.mjs。
 *
 * 与既有 probe 的 esbuild.transform 模式一致,只是递归加载相对 TS 依赖,
 * 便于直接验证未构建的宿主源码。优先使用插件自己的依赖;本机切回
 * registry 时插件 node_modules 可能被 pnpm 移除,允许借工作区已有工具,
 * 但绝不自动安装依赖或使用网络。
 */
import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const toolRoots = [
  new URL('../package.json', import.meta.url),
  new URL('../../dsh-code-review/package.json', import.meta.url),
  new URL('../../dsh-proxy-router/package.json', import.meta.url),
]
let transformSync
for (const root of toolRoots) {
  try {
    ;({ transformSync } = createRequire(root)('esbuild'))
    break
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error
  }
}
if (transformSync === undefined) throw new Error('源码探针需要本机已有 esbuild,不会自动安装')

/** 每次调用单独缓存,避免不同假时钟/服务 mock 之间共享模块状态。 */
export function loadSourceModule(entry, mocks = {}) {
  const cache = new Map()
  const load = (filename) => {
    if (cache.has(filename)) return cache.get(filename).exports
    const module = { exports: {} }
    cache.set(filename, module)
    const { code } = transformSync(readFileSync(filename, 'utf8'), {
      loader: filename.endsWith('.tsx') ? 'tsx' : 'ts',
      format: 'cjs',
      target: 'es2022',
      jsx: 'automatic',
      sourcefile: filename,
    })
    const require = (specifier) => {
      if (Object.hasOwn(mocks, specifier)) return mocks[specifier]
      if (!specifier.startsWith('.')) return createRequire(filename)(specifier)
      const base = resolve(dirname(filename), specifier)
      const path = [base, `${base}.ts`, `${base}.tsx`].find((candidate) => existsSync(candidate))
      if (path === undefined) throw new Error(`源码探针找不到相对模块 ${specifier}`)
      return load(path)
    }
    new Function('require', 'module', 'exports', code)(require, module, module.exports)
    return module.exports
  }
  return load(entry instanceof URL ? fileURLToPath(entry) : resolve(entry))
}
