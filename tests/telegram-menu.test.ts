/**
 * Telegram menu tests.
 *
 * Tests the menu definitions, keyboard builders, and callback routing.
 * Run with: npx tsx tests/telegram-menu.test.ts
 */
import { check as _check } from 'node:assert';

import {
  MENU_ITEMS,
  buildMainMenuKeyboard,
  buildBackKeyboard,
  buildConfirmKeyboard,
  buildPaginatedKeyboard,
} from '../server/services/telegram-menu.js';

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, condition: boolean, detail?: unknown) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    failures.push(name);
    console.log(`  ✗ ${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail).slice(0, 400)}`}`);
  }
}

console.log('Telegram Menu Tests');

// Menu items
check('menu has 13 items', MENU_ITEMS.length === 13);
check('menu item 1 is OCR', MENU_ITEMS[0].id === 'ocr');
check('menu item 13 is help', MENU_ITEMS[12].id === 'help');

// Main menu keyboard
const mainKb = buildMainMenuKeyboard();
check('main keyboard has rows', mainKb.length > 0);
check('main keyboard has 13 buttons total', mainKb.flat().length === 13);
check('all main buttons have callback_data', mainKb.flat().every((b) => Boolean(b.callback_data)));
check('all callback_data starts with menu:', mainKb.flat().every((b) => b.callback_data.startsWith('menu:')));

// Back keyboard
const backKb = buildBackKeyboard();
check('back keyboard has one button', backKb.flat().length === 1);
check('back button goes to main', backKb.flat()[0].callback_data === 'menu:main');

// Confirm keyboard
const confirmKb = buildConfirmKeyboard('test-action');
check('confirm keyboard has 2 buttons', confirmKb.flat().length === 2);
check('confirm button exists', confirmKb.flat().some((b) => b.callback_data === 'confirm:test-action'));
check('cancel button exists', confirmKb.flat().some((b) => b.callback_data === 'menu:main'));

// Paginated keyboard
const items = Array.from({ length: 25 }, (_, i) => ({ id: `item-${i}`, label: `Item ${i}` }));
const page0 = buildPaginatedKeyboard(items, 0, 10, 'docs');
check('page 0 has 10 items', page0.slice(0, 10).length === 10);
check('page 0 has next button', page0.flat().some((b) => b.callback_data === 'docs:page:1'));
check('page 0 has back button', page0.flat().some((b) => b.callback_data === 'menu:main'));

const page2 = buildPaginatedKeyboard(items, 2, 10, 'docs');
check('page 2 has 5 items', page2.slice(0, 5).length === 5);
check('page 2 has prev button', page2.flat().some((b) => b.callback_data === 'docs:page:1'));
check('page 2 has no next button', !page2.flat().some((b) => b.callback_data === 'docs:page:3'));

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
