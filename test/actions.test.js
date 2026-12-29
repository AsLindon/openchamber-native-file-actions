import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { plan } from '../service/main.js'

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'actions-'))
  t.after(() => fs.rm(tmp, {recursive:true, force:true}))
  const directory = path.join(tmp, 'project')
  await fs.mkdir(directory)
  return {directory, run:(file, action='open-default') => plan({directory, path:file, action})}
}

test('opens calendar, RAW and document paths as single arguments', async t => {
  const {directory,run} = await fixture(t)
  for (const name of ['日历 event.ICS','photo.raf','a & b.pdf','report.xlsx']) {
    const file = path.join(directory,name)
    await fs.writeFile(file,'')
    assert.deepEqual(await run(name), [await fs.realpath(file)])
  }
})

test('reveals unsupported files and refuses to launch them', async t => {
  const {directory,run} = await fixture(t)
  const file = path.join(directory,'sample.command')
  await fs.writeFile(file,'')
  await assert.rejects(run(file))
  assert.deepEqual(await run(file,'reveal-finder'), ['-R',await fs.realpath(file)])
})

test('blocks traversal and symlinks out of the selected project', async t => {
  const {directory,run} = await fixture(t)
  const outside = path.join(directory,'..','outside.txt')
  await fs.writeFile(outside,'')
  await fs.symlink(outside,path.join(directory,'alias.txt'))
  for (const name of ['../outside.txt','alias.txt',outside]) {
    await assert.rejects(run(name))
    await assert.rejects(run(name,'reveal-finder'))
  }
})

test('blocks executable documents, bundles and invalid actions', async t => {
  const {directory,run} = await fixture(t)
  await fs.writeFile(path.join(directory,'test.pdf'),'',{mode:0o755})
  await fs.mkdir(path.join(directory,'Test.app'))
  await assert.rejects(run('test.pdf'))
  await assert.rejects(run('Test.app'))
  await assert.rejects(run('test.pdf','unknown'))
})
