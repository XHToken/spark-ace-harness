import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { zipSync, strToU8 } from 'fflate'
import { deliverableProblem } from '../src/policy/delivery-check.js'

const archive = files => Buffer.from(zipSync(Object.fromEntries(
  Object.entries(files).map(([name, content]) => [name, strToU8(content)]),
)))

test('Office bytes and on-disk files have identical validation outcomes', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'office-validation-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const word = text => archive({ 'word/document.xml': text })
  const excel = rows => archive({
    'xl/workbook.xml': '<workbook><sheet name="Data" r:id="rId1"/></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationship Id="rId1" Target="worksheets/sheet1.xml"/>',
    'xl/worksheets/sheet1.xml': '<sheetData>' + rows + '</sheetData>',
  })
  for (const [name, bytes, valid] of [
    ['ok.docx', word('<w:t>Draft</w:t>'), true],
    ['empty.docx', word('<w:document/>'), false],
    ['empty.xlsx', Buffer.alloc(0), false],
    ['header.xlsx', excel('<row r="1"></row>'), false],
    ['data.xlsx', excel('<row r="1"></row><row r="2"></row>'), true],
    ['invalid.pptx', Buffer.from('not a zip'), false],
    ['slides.pptx', archive({ 'ppt/presentation.xml': '<presentation/>' }), true],
  ]) {
    const file = path.join(directory, name)
    const result = deliverableProblem(file, bytes)
    assert.equal(result === null, valid, name)
    await writeFile(file, bytes)
    assert.equal(deliverableProblem(file), result, name)
  }
  assert.throws(() => deliverableProblem('ok.docx', 'not bytes'), TypeError)
  assert.throws(() => deliverableProblem('ok.pdf', Buffer.alloc(1)), TypeError)
})
