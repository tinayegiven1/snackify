import { describe, expect, it } from 'vitest';
import { loadConfig, readDatabaseUrl } from '../config/env.js';

const DATABASE_URL = 'postgres://snackify_app:s3cret-pass@localhost:5432/snackify_dev';

describe('loadConfig', () => {
  it('uses safe development defaults for everything except the database', () => {
    expect(loadConfig({ DATABASE_URL })).toEqual({
      nodeEnv: 'development',
      port: 3000,
      corsOrigins: ['http://localhost:8080'],
      databaseUrl: DATABASE_URL,
      businessTimezone: 'Africa/Harare',
      billingWeekStartsOn: 1,
      baseCurrency: 'USD',
      paymentTermsDays: 7,
      business: { name: 'Snackify', contact: null },
      webAppDir: null,
      trustProxyHops: 0,
      receipts: { stockAvailableBeforeVerification: true },
      orders: { allowBackorders: true },
      whatsapp: null,
      pamusika: null,
      attachments: {
        storageDir: expect.stringMatching(/storage[\\/]attachments$/),
        maxBytes: 10485760,
      },
    });
  });

  it('sets up Pamusika only when its address, both keys and the business number are given', () => {
    const settings = {
      PAMUSIKA_URL: 'https://example.supabase.co/',
      PAMUSIKA_ANON_KEY: 'anon-key-for-tests-0123456789',
      PAMUSIKA_API_KEY: 'secret-key-for-tests',
      PAMUSIKA_BUSINESS_ID: '36',
    };
    expect(
      loadConfig({ DATABASE_URL, ...settings, PUBLIC_URL: 'https://snackify.test/' }).pamusika,
    ).toEqual({
      url: 'https://example.supabase.co',
      anonKey: settings.PAMUSIKA_ANON_KEY,
      apiKey: settings.PAMUSIKA_API_KEY,
      businessId: 36,
      pollMinutes: 5,
      publicUrl: 'https://snackify.test',
    });
    expect(loadConfig({ DATABASE_URL, PAMUSIKA_API_KEY: '' }).pamusika).toBeNull();
    const missing = () => loadConfig({ DATABASE_URL, ...settings, PAMUSIKA_BUSINESS_ID: '' });
    expect(missing).toThrow(/missing: PAMUSIKA_BUSINESS_ID/);
    // The secret key is never echoed in an error.
    expect(missing).not.toThrow(settings.PAMUSIKA_API_KEY);
  });

  it('sets up WhatsApp only when both the access token and the phone number id are given', () => {
    const token = 'EAAG-test-access-token-0123456789';
    expect(
      loadConfig({
        DATABASE_URL,
        WHATSAPP_ACCESS_TOKEN: token,
        WHATSAPP_PHONE_NUMBER_ID: '1098765432',
      }).whatsapp,
    ).toEqual({
      accessToken: token,
      phoneNumberId: '1098765432',
      templateName: 'goods_received_note',
      templateLanguage: 'en',
      apiVersion: 'v23.0',
    });
    // Docker passes unset variables as empty text: that is "not set up", not an error.
    expect(
      loadConfig({ DATABASE_URL, WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '' })
        .whatsapp,
    ).toBeNull();
    expect(() => loadConfig({ DATABASE_URL, WHATSAPP_ACCESS_TOKEN: token })).toThrow(
      /set both to send on WhatsApp/,
    );
    // The token is never echoed in an error.
    expect(() =>
      loadConfig({ DATABASE_URL, WHATSAPP_ACCESS_TOKEN: token, WHATSAPP_PHONE_NUMBER_ID: 'abc' }),
    ).toThrow(/WHATSAPP_PHONE_NUMBER_ID/);
    expect(() =>
      loadConfig({ DATABASE_URL, WHATSAPP_ACCESS_TOKEN: token, WHATSAPP_PHONE_NUMBER_ID: 'abc' }),
    ).not.toThrow(token);
  });

  it('reads PORT, NODE_ENV and a comma-separated list of CORS origins', () => {
    const config = loadConfig({
      DATABASE_URL,
      NODE_ENV: 'production',
      PORT: '8081',
      CORS_ORIGINS: 'https://app.example.com, http://localhost:8080',
    });

    expect(config.nodeEnv).toBe('production');
    expect(config.port).toBe(8081);
    expect(config.corsOrigins).toEqual(['https://app.example.com', 'http://localhost:8080']);
  });

  it('requires DATABASE_URL', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL: Required/);
  });

  it('rejects a DATABASE_URL that is not PostgreSQL, without echoing it', () => {
    const notPostgres = 'mysql://snackify_app:s3cret-pass@localhost:3306/snackify';
    expect(() => loadConfig({ DATABASE_URL: notPostgres })).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: notPostgres })).not.toThrow(/s3cret-pass/);
  });

  it('rejects an invalid PORT without echoing the value', () => {
    expect(() => loadConfig({ DATABASE_URL, PORT: 'not-a-port-value' })).toThrow(/PORT/);
    expect(() => loadConfig({ DATABASE_URL, PORT: 'not-a-port-value' })).not.toThrow(
      /not-a-port-value/,
    );
    expect(() => loadConfig({ DATABASE_URL, PORT: '70000' })).toThrow(/PORT/);
  });

  it('rejects an unknown NODE_ENV', () => {
    expect(() => loadConfig({ DATABASE_URL, NODE_ENV: 'staging' })).toThrow(/NODE_ENV/);
  });

  it('rejects a wildcard CORS origin', () => {
    expect(() => loadConfig({ DATABASE_URL, CORS_ORIGINS: '*' })).toThrow(/CORS_ORIGINS/);
  });

  it('rejects CORS origins with a path or trailing slash', () => {
    expect(() => loadConfig({ DATABASE_URL, CORS_ORIGINS: 'http://localhost:8080/' })).toThrow(
      /CORS_ORIGINS/,
    );
  });

  it('rejects an empty CORS origin list', () => {
    expect(() => loadConfig({ DATABASE_URL, CORS_ORIGINS: ' , ' })).toThrow(/CORS_ORIGINS/);
  });

  it('reads the billing settings and rejects nonsense', () => {
    const config = loadConfig({
      DATABASE_URL,
      BILLING_WEEK_STARTS_ON: 'sunday',
      PAYMENT_TERMS_DAYS: '14',
    });
    expect(config).toMatchObject({ billingWeekStartsOn: 7, paymentTermsDays: 14 });

    for (const days of ['-1', '400', '7.5', 'a week']) {
      expect(() => loadConfig({ DATABASE_URL, PAYMENT_TERMS_DAYS: days }), days).toThrow(
        /PAYMENT_TERMS_DAYS/,
      );
    }
    expect(() => loadConfig({ DATABASE_URL, BILLING_WEEK_STARTS_ON: 'funday' })).toThrow(
      /BILLING_WEEK_STARTS_ON/,
    );
  });
});

describe('readDatabaseUrl', () => {
  it('returns a valid PostgreSQL URL', () => {
    expect(
      readDatabaseUrl('MIGRATION_DATABASE_URL', { MIGRATION_DATABASE_URL: DATABASE_URL }),
    ).toBe(DATABASE_URL);
  });

  it('names the missing variable', () => {
    expect(() => readDatabaseUrl('MIGRATION_DATABASE_URL', {})).toThrow(
      /MIGRATION_DATABASE_URL: Required/,
    );
  });
});
