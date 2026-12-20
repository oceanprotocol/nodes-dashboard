import { withBotId } from 'botid/next/config';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Vercel ships only files traced by @vercel/nft, which mis-traces packages
  // using the `module-sync` exports condition -> MODULE_NOT_FOUND at runtime.
  // - get-intrinsic helpers: `module-sync` points at an un-traced `require.mjs`
  //   (https://github.com/vercel/next.js/issues/90567).
  // - interface-store and friends: `module-sync` points at `./src/index.js`,
  //   which is not published, so their `dist` entry is never traced.
  outputFileTracingIncludes: {
    '/**/*': [
      './node_modules/async-function/**/*',
      './node_modules/async-generator-function/**/*',
      './node_modules/generator-function/**/*',
      './node_modules/interface-store/**/*',
      './node_modules/interface-datastore/**/*',
      './node_modules/datastore-core/**/*',
      './node_modules/@libp2p/websockets/**/*',
      './public/disposable-email-blacklist.conf',
    ],
  },
  turbopack: {
    rules: {
      '*.svg': {
        loaders: ['@svgr/webpack'],
        as: '*.js',
      },
    },
  },
  webpack(config) {
    config.module.rules.push({
      test: /\.svg$/,
      use: ['@svgr/webpack'],
    });
    // Force all @solana/codecs-core imports to resolve to the root-level v5.5.1,
    // which is a superset of v2.3.0 exports. Without this, webpack deduplicates
    // the module to the v2.3.0 copy (nested in @solana/kit), causing build errors
    // when @privy-io/react-auth's transitive Solana deps import `toArrayBuffer`.
    config.resolve.alias = {
      ...config.resolve.alias,
      '@solana/codecs-core': path.resolve(__dirname, 'node_modules/@solana/codecs-core'),
      // @privy-io/react-auth optionally imports @farcaster/mini-app-solana but we
      // don't use Farcaster; stub it out so webpack doesn't fail on a missing module.
      '@farcaster/mini-app-solana': false,
      // @walletconnect/universal-provider is not hoisted to root but is bundled inside
      // @walletconnect/ethereum-provider/node_modules — point webpack there directly.
      '@walletconnect/universal-provider': path.resolve(
        __dirname,
        'node_modules/@walletconnect/ethereum-provider/node_modules/@walletconnect/universal-provider'
      ),
    };
    // viem's nested ox package uses dynamic require(variable) in its tempo module,
    // which webpack flags as a critical error. Suppress it — it doesn't affect runtime.
    config.ignoreWarnings = [
      ...(config.ignoreWarnings || []),
      /Critical dependency: the request of a dependency is an expression/,
    ];
    return config;
  },
  async headers() {
    return [
      {
        // The browser only picks up a new worker if it can actually re-fetch this file; a cached
        // copy pins whatever shipped first. Everything else in /public may cache normally.
        source: '/sw.js',
        headers: [{ key: 'Cache-Control', value: 'no-cache, no-store, must-revalidate' }],
      },
      {
        // Kept apart from the nonce policy in src/proxy.ts because none of these can break a
        // third-party script, so they can be enforced now while that policy is still Report-Only.
        source: '/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'" },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
          // Turns off only features the app never uses; camera and USB/HID stay allowed because Ramp's
          // KYC and Ledger need them.
          { key: 'Permissions-Policy', value: 'geolocation=(), browsing-topics=()' },
        ],
      },
    ];
  },
  env: {
    INCENTIVE_BACKEND_URL: process.env.INCENTIVE_BACKEND_URL,
  },
  transpilePackages: [
    '@mui/x-data-grid',
    '@mui/x-data-grid-pro',
    '@mui/x-data-grid-premium',
    '@account-kit/react',
    '@account-kit/infra',
    '@account-kit/signer',
    '@account-kit/core',
    '@aa-sdk/core',
    '@solana/wallet-adapter-wallets',
    '@solana/wallet-adapter-ledger',
    '@ledgerhq/errors',
    // CJS module; named imports from it fail Node.js ESM static analysis unless
    // webpack bundles it (handling CJS interop) rather than leaving it for Node.js.
    '@ledgerhq/hw-transport',
    // Bundled by webpack so the @reown/appkit-scaffold-ui nested controllers@1.7.2
    // (vs root 1.7.8) doesn't cause webpack version-mismatch errors. The nested
    // @account-kit/react@4.88.4 here does NOT import @ledgerhq.
    '@privy-io/alchemy-migration',
  ],
};

export default withBotId(nextConfig);
