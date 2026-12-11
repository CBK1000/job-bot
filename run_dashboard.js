require('./paths');
// run_dashboard.js — boot the local dashboard
require('dotenv').config();
const { start } = require('./dashboard/server');
start();
