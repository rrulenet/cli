#!/usr/bin/env node
import './require-temporal.js'
import {execute} from '@oclif/core'

await execute({development: true, dir: import.meta.url})
