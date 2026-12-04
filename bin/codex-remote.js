#!/usr/bin/env node
'use strict';
require('../src/wrapper').main(process.argv.slice(2)).catch((e) => {
  console.error('codex-remote:', e && e.message ? e.message : e);
  process.exit(1);
});
