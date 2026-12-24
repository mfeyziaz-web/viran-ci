# ممیزی آمادگی محیط تست محلی برای Prototype رایگان Data Plane

**وضعیت:** ممیزی پیکربندی اولیه به‌همراه راستی‌آزمایی تکمیلی CI؛ هیچ کد اجرایی یا منبع Cloudflare در این ممیزی تغییر نکرده است.

## ۱. محدوده بررسی

Branch: `develop`

فایل‌های بررسی‌شده:
- `package.json`
- `wrangler.jsonc`
- `vitest.config.ts`
- `test/fixtures/viran-test-worker.ts`
- `test/apply-migrations.ts`
- `test/worker.test.ts`
- `test/worker-native-vless.test.ts`
- `test/data-plane-provider.test.ts`
- `src/index.ts`
- `src/providers/worker-native/vless.ts`
- `.github/workflows/worker-runtime.yml`
- `scripts/deploy-blocked.mjs`

## ۲. نتیجه محیط تست

### موارد تأییدشده در پیکربندی

1. Vitest از `@cloudflare/vitest-plugin` استفاده می‌کند.
2. تست Worker از fixture محلی `test/fixtures/viran-test-worker.ts` به entry اصلی `src/index.ts` متصل می‌شود.
3. `remoteBindings: false` صریحاً تنظیم شده است؛ بنابراین پیکربندی تست برای اتصال به Remote Bindings طراحی نشده است.
4. محیط Wrangler تست با نام `test` از D1های محلی با شناسه‌های placeholder استفاده می‌کند.
5. Durable Object آزمایشی `QuotaLedgerDO` با migration آزمایشی SQLite تعریف شده است.
6. Migrationهای D1 از مسیرهای محلی `test/fixtures/migrations` و `migrations` خوانده و روی دیتابیس‌های تست اعمال می‌شوند.
7. اسکریپت‌های موجود شامل `npm test`، `npm run typecheck` و `npm run cf-typegen` هستند.
8. اسکریپت `npm run deploy` عمداً با exit code غیرصفر مسدود است.
9. Workflow مربوط به Worker پس از نصب وابستگی‌ها، type generation، typecheck و تست‌ها، مسدودبودن deploy را نیز بررسی می‌کند.

## ۳. وضعیت کد موجود برای شروع Prototype

### Parser

`src/providers/worker-native/vless.ts` یک parser محدود برای هدر اولیه VLESS دارد:
- نسخه صفر و UUID
- فرمان TCP
- IPv4، IPv6 و Domain
- اعتبارسنجی اولیه port و hostname
- حفظ payload بعد از header
- تشخیص header ناقص
- رد UDP، Mux و Addons

این کد socket باز نمی‌کند، WebSocket Upgrade انجام نمی‌دهد، اشتراک را authenticate نمی‌کند، destination را resolve/dial نمی‌کند و relay داده انجام نمی‌دهد.

### Worker entry

`src/index.ts` فعلاً مسیرهای Telegram webhook، گزارش Usage و Health را route می‌کند. مسیر WebSocket Upgrade یا TCP relay در entry مشاهده نشد.

### تست Parser

`test/worker-native-vless.test.ts` تست‌های parser را پوشش می‌دهد؛ این تست‌ها اثبات WebSocket، اتصال TCP، انتقال دوطرفه یا اندازه‌گیری واقعی مصرف نیستند.

### تست Provider

`test/data-plane-provider.test.ts` برای آزمایش helperهای قرارداد، یک شیء capability نمونه می‌سازد. آن نمونه مقادیر `supportsPerSubscriptionQuota`، `supportsExpiryEnforcement` و `durableAcrossRuntimeRestart` را true قرار می‌دهد؛ این مقادیر صرفاً fixture تست هستند و نباید به‌عنوان قابلیت Provider واقعی یا پیاده‌سازی‌شده تفسیر شوند. Registry واقعی در تست خالی است و Provider عملیاتی از آن resolve نمی‌شود.

## ۴. ریسک‌ها و پیش‌شرط‌های قبل از کدنویسی

1. در شروع Prototype باید از ایجاد Remote Bindings و هرگونه Wrangler remote operation جلوگیری شود.
2. تست handshake باید جدا از تست relay باشد تا خطاهای پروتکل قبل از بازکردن socket شناسایی شوند.
3. ابتدا تست‌های واحد WebSocket handler و lifecycle با mock socket انجام شود؛ سپس integration test محلی با socket قابل‌کنترل.
4. برای تست مقصد TCP، نباید از شبکه خصوصی یا مقصدهای غیرمجاز استفاده شود؛ تست باید با یک fixture کنترل‌شده و عمومی/محلیِ مجاز در محیط تست انجام شود، بدون آنکه این مقصد در runtime production مجاز شود.
5. هر capability مربوط به quota، expiry، usage reports و durability تا وقتی end-to-end اثبات نشده false یا unavailable باقی بماند.
6. تست‌های مربوط به مصرف باید Upload و Download را مستقل بسنجند و قطع ناگهانی، retry، sequence gap و duplicate را پوشش دهند.
7. هیچ تست محلی به‌تنهایی مجوز فعال‌سازی مسیر مشتری یا Final Watermark نیست.

## ۵. حکم آمادگی اولیه

در ممیزی اولیه، صرفاً پیکربندی بررسی شده بود و تست اجرایی انجام نشده بود. وضعیت کنونی پس از بررسی تکمیلی در بخش ۷ آمده است.

- Remote Bindings در Vitest: **صریحاً غیرفعال**
- Deploy Guard: **در مخزن موجود**
- Parser اولیه: **موجود، محدود به parsing**
- WebSocket handler: **وجود ندارد**
- TCP relay: **وجود ندارد**
- حسابداری واقعی حین relay: **وجود ندارد**
- Provider عملیاتی: **اثبات نشده**

## ۶. گام بعدی مجاز

پس از ثبت شواهد اجرای کامل تست‌های فعلی، گام مجاز طراحی و پیاده‌سازی محدود WebSocket handshake با تست مستقل است. شکست یا ناتمام‌ماندن هر تست باید پیش از رفتن به مرحله بعد تعیین تکلیف شود.

هیچ Cloudflare resource، secret، binding، account، domain یا deployment در این گام تغییر نمی‌کند.

## ۷. راستی‌آزمایی تکمیلی CI برای کد فعلی

در بررسی تکمیلی، آخرین اجرای موفق Workflow مربوط به Worker پیدا شد:

- Workflow: `VIRAN Worker runtime`
- Run ID: `48100282716`
- Commit اجراشده: `3b69e1f42bffa647f90459198220676d9fa230b7`
- نتیجه کلی: `success`
- Job: `Typecheck and runtime tests`
- نتیجه Typecheck: `success`
- نتیجه Run Worker runtime tests: `success`
- نتیجه Verify production deployment remains blocked: `success`
- لینک: https://github.com/mfeyziaz-web/viran/actions/runs/48100282716

HEAD فعلی شاخه `develop` در زمان بررسی `12ddb418dee37f6486b2778a3f0d50c7a968dc2a` بود. مقایسه رسمی GitHub بین Commit اجراشده و HEAD فعلی، وضعیت `ahead` با ۱۱ Commit جلوتر و صفر Commit عقب‌تر را نشان داد. تمام ۱۱ فایل تغییرکرده صرفاً اسناد معماری در مسیر `docs/architecture/` بودند؛ هیچ فایل اجرایی، تست، package، TypeScript config، Wrangler config یا workflow تغییر نکرده بود.

بنابراین نتیجه دقیق این است:
- تست‌ها و Typecheck برای همان کد اجرایی و تستی که اکنون در HEAD وجود دارد، در CI با موفقیت اجرا شده‌اند.
- Commitهای بعدی فقط مستندات را اضافه کرده‌اند؛ پس شواهد موفقیت به کد فعلی قابل انتساب است.
- Workflow جدیدی برای Commitهای صرفاً مستنداتی اجرا نشده است؛ این موضوع نقص تست کد نیست، چون فایل‌های اجرایی تغییر نکرده‌اند.
- این نتیجه اثبات اجرای WebSocket، TCP relay، مصرف واقعی یا حسابداری Data Plane نیست؛ آن قابلیت‌ها هنوز وجود ندارند.

## ۸. مرز اجرا و ایمنی

- هیچ تستی از این بررسی به Cloudflare Remote Binding متصل نشده است؛ پیکربندی Vitest دارای `remoteBindings: false` است.
- در Workflow بررسی‌شده، مرحله Deploy Guard موفق بوده و اجرای `npm run deploy` مسدود مانده است.
- هیچ Worker، D1، DO، KV، R2، Secret، Binding، Route یا دامنه Cloudflare در این بررسی تغییر نکرده است.
- هیچ Deploy یا remote Wrangler اجرا نشده است.
- WireGuard و UDP خارج از این فاز هستند.
