import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

test('client bundle registers the settings panel under the new name', () => {
  let loaded
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(definition) {
          loaded = definition
        },
      },
    },
  }
  vm.runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), sandbox)
  assert.ok(loaded, 'bundle should call the module loader')
  assert.equal(loaded.id, 'dsh-voice-hints')

  const react = {
    createElement() {},
    useState() {},
    useEffect() {},
    useRef() {},
  }
  const exports = loaded.factory((name) => {
    assert.equal(name, 'react')
    return react
  })
  assert.deepEqual([...exports.inject], ['slots'])

  let registered
  const ctx = {
    slots: {
      inject(name, callback) {
        assert.equal(name, 'plugins.bundle.config')
        callback()
      },
      register(meta, component) {
        registered = { meta, component }
        return () => {}
      },
    },
  }
  exports.apply(ctx)
  assert.equal(registered.meta.name, 'plugins.bundle.config')
  assert.equal(registered.meta.key, 'dsh-voice-hints')
  assert.equal(typeof registered.component, 'function')
})
