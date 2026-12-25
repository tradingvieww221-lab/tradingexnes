import { getStore } from '@netlify/blobs';
import tower from '../lib/tower.js';
import lab from '../lib/lab.js';
import gsheet from '../lib/gsheet.js';
export default async () => {
  try { await gsheet.ensure(getStore('tower'), getStore('lab')); } catch (e) { /* Sheets opsional */ }
  await tower.runOnce(getStore('tower'), false, getStore('mt5-trading'), getStore('lab'));
  // M15 Lab berjalan terpisah; kegagalannya tidak boleh mengganggu Control Tower.
  try { await lab.runLab(getStore('lab'), getStore('tower'), getStore('mt5-trading'), false, undefined, { regStore: getStore('mt5-accounts'), mk: n => getStore(n) }); } catch (e) { /* abaikan */ }
  try { await gsheet.push(getStore('tower'), getStore('lab'), false); } catch (e) { /* Sheets opsional */ }
};
export const config = { schedule: '2,17,32,47 * * * *' };
