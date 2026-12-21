import { dbQuery } from './server/db/index.js';

Promise.all([
  dbQuery("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'conversation_summaries'"),
  dbQuery("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'retry_logs'"),
  dbQuery("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'agents' AND column_name = 'memory_retention_config'"),
  dbQuery("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'jobs' AND column_name IN ('progress', 'cancelled_at', 'completed_steps', 'total_steps')"),
]).then(([res, res2, res3, res4]) => {
  console.log('conversation_summaries:', res.rows);
  console.log('retry_logs:', res2.rows);
  console.log('agents memory_retention_config:', res3.rows);
  console.log('jobs columns:', res4.rows);
}).catch(console.error);