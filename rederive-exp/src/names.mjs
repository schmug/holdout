// Vocabulary for realistic-looking identifiers. Exported names are kept globally unique,
// which mirrors most real codebases' public APIs and keeps "look up by name" well defined.

export const DOMAINS = [
  'billing', 'ledger', 'quota', 'routing', 'metrics', 'cache', 'auth', 'session', 'invoice',
  'catalog', 'pricing', 'shipping', 'inventory', 'payroll', 'audit', 'search', 'ranking',
  'storage', 'network', 'scheduler', 'telemetry', 'alerts', 'reports', 'tenants', 'limits',
  'refunds', 'credits', 'orders', 'carts', 'coupons', 'loyalty', 'fraud', 'kyc', 'ingest',
  'export', 'backup', 'replica', 'shards', 'queues', 'workers', 'builds', 'deploys', 'flags',
  'experiments', 'cohorts', 'segments', 'forecast', 'budgets',
];

export const NUM_VERBS = [
  'calc', 'compute', 'score', 'measure', 'scale', 'blend', 'rank', 'weigh', 'tally', 'adjust',
  'derive', 'project', 'estimate', 'normalize', 'quantize', 'reduce', 'accrue', 'clamp',
  'mix', 'shift',
];
export const STR_VERBS = ['describe', 'format', 'render', 'label', 'summarize'];
export const REPORT_VERBS = ['report', 'digest', 'brief'];

export const NOUNS = [
  'Budget', 'Quota', 'Index', 'Ratio', 'Margin', 'Offset', 'Weight', 'Credit', 'Ledger',
  'Bucket', 'Window', 'Signal', 'Factor', 'Queue', 'Packet', 'Vector', 'Sample', 'Cohort',
  'Region', 'Tenant', 'Shard', 'Batch', 'Epoch', 'Token', 'Cursor', 'Lease', 'Quorum',
  'Replica', 'Latency', 'Backlog', 'Penalty', 'Bonus', 'Discount', 'Surcharge', 'Tax',
  'Fee', 'Tier', 'Score', 'Rate', 'Limit', 'Burst', 'Drift', 'Jitter', 'Spread', 'Yield',
  'Churn', 'Uptime', 'Load', 'Cost', 'Usage',
];

export const CONST_PREFIXES = ['RATE', 'LIMIT', 'OFFSET', 'FACTOR', 'BASE', 'STEP', 'SCALE', 'BIAS'];
export const UNITS = ['units', 'credits', 'ms', 'ops', 'req', 'pts', 'kb', 'jobs'];
export const MESSAGE_WORDS = ['score', 'total', 'value', 'level', 'amount', 'reading', 'tally', 'figure'];
export const RENAME_SUFFIXES = ['Next', 'Safe', 'Core', 'Impl', 'Fast', 'Base', 'Std', 'Lite'];
