import Module, { createRequire } from 'module'
import type SharpType from 'sharp'

/**
 * sharp, with its WebAssembly build on Linux.
 *
 * On Linux, Electron exposes its own GLib symbols to native modules, and they
 * clash with the GLib inside sharp's prebuilt libvips: the main process dies
 * on the first image ("Bail out! ... VIPS_IS_OBJECT"), e.g. on Ubuntu.
 * Electron won't change this (electron/electron#46323), so on Linux sharp's
 * native binding is swapped for @img/sharp-wasm32, which has no GLib to clash.
 * sharp's JS loads its binding from lib/sharp.js; putting the wasm binding in
 * the require cache under that path makes sharp use it.
 *
 * TIMELINE_SHARP=native keeps the native binding (e.g. one built from source
 * against a matching system libvips).
 */
const req = createRequire(__filename)

function useWasmBinding(): void {
  if (process.platform !== 'linux' || process.env.TIMELINE_SHARP === 'native') return
  const bindingPath = req.resolve('sharp/lib/sharp.js')
  if (req.cache[bindingPath]) return
  try {
    const sharpReq = createRequire(bindingPath)
    const binding = sharpReq('@img/sharp-wasm32/sharp.node')
    const m = new Module(bindingPath)
    m.filename = bindingPath
    m.loaded = true
    m.exports = binding
    req.cache[bindingPath] = m
    console.log('[sharp] using the WebAssembly build')
  } catch (err) {
    console.warn('[sharp] WebAssembly build not available, using the native one:', (err as Error).message)
  }
}

useWasmBinding()

const sharp: typeof SharpType = req('sharp')
export default sharp
