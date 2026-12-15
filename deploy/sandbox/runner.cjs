'use strict'
// Runs only inside a disposable container. The filesystem starts empty on every run.
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { files, entry } = JSON.parse(fs.readFileSync(0,'utf8'))
for (const {name,text} of files) {
  const destination = path.resolve('/work',name)
  if (!destination.startsWith('/work/')) throw Error('bad path')
  fs.mkdirSync(path.dirname(destination),{recursive:true,mode:0o700})
  fs.writeFileSync(destination,text,{flag:'wx',mode:0o600})
}
const target=path.resolve('/work',entry)
if (!target.startsWith('/work/')||!files.some(f=>f.name===entry)) throw Error('bad entry')
process.argv=[process.execPath,target]
import(pathToFileURL(target).href).catch(error=>{console.error(error);process.exitCode=1})
