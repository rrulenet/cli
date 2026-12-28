#!/usr/bin/env node
import './require-temporal.js'
import {execute} from '@oclif/core'

await execute({dir: import.meta.url})
