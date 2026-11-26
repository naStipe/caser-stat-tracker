// Self-hosted Supabase on the monitor server (/root/db there) for cloud sync. The publishable key is meant to be public: it only lets a client
// call the sync functions and read rows for a sync key it already knows (see the migration's policies).
export const CLOUD_URL = 'https://185-159-75-155.sslip.io';
export const CLOUD_KEY = 'sb_publishable_21xYSfcJ6yxDglYRAEySbR_zKfl0koy';
export const CLOUD_HOST = '185-159-75-155.sslip.io';
