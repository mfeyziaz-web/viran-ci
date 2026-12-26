# ممیزی آمادگی تست و CI برای Authorization چرخه‌عمر Data Plane

**وضعیت:** ممیزی ایستا و پیشنهاد مرحله‌بندی؛ فقط مستندات.  
**Snapshot:** شاخه `test/data-plane-lifecycle-authorization-conformance-plan`، commit `a452f9443ba803d3dc9814b45a81d74e0bb75f92`.  
**محدودیت:** هیچ تست اجرایی، Runtime، dependency، workflow، DDL، migration، binding، secret، route، scheduler، Cloudflare resource، deployment یا merge تغییر نکرده است.

## ۱. خلاصه اجرایی

مخزن از قبل زیرساخت تست مناسب برای ادامه کار دارد: Vitest، Cloudflare Vitest Plugin، Miniflare و D1 آزمایشی. TypeScript نیز dependency مستقیم پروژه است؛ بنابراین امکان ساخت Guard مبتنی بر TypeScript Compiler API بدون dependency جدید وجود دارد.

تست‌های فعلی Source Lifecycle، صحت مسیرهای عادی Enrollment/Rotation/Revoke و Challenge proof را بررسی می‌کنند، اما در فایل‌های ممیزی‌شده هیچ تستی وجود ندارد که Authorization Context اجباری، permission، scope، principal یا fencing را در مرز Lifecycle enforce کند. همچنین تستی برای اثبات صفر mutation در تمام جداول Lifecycle هنگام رد authorization پیدا نشد.

## ۲. زیرساخت تست موجود

### ۲.۱ Package و ابزارها

در `package.json`:

- `test`: اجرای `vitest run`
- `typecheck`: اجرای `tsc --noEmit`
- `@cloudflare/vitest-plugin` موجود است.
- `vitest` موجود است.
- `typescript` به‌عنوان devDependency مستقیم موجود است.
- اسکریپت lint یا architecture-guard مستقل در scripts فعلی package مشاهده نشد.

در `vitest.config.ts`:

- Worker تست از `test/fixtures/viran-test-worker.ts` بارگذاری می‌شود.
- Cloudflare Vitest Plugin و Miniflare استفاده می‌شوند.
- `remoteBindings: false` تنظیم شده است.
- Migrationهای تست و Migrationهای Production در bindingهای مجزا خوانده می‌شوند.
- `test/apply-migrations.ts` به‌عنوان setup file اجرا می‌شود.

این پیکربندی برای تست‌های محلی/CI مناسب است؛ هیچ binding راه دور یا حساب Cloudflare برای این ممیزی استفاده نشده است.

### ۲.۲ Workflow اصلی

فایل `.github/workflows/required-ci.yml` دو job اصلی دارد:

1. SQLite schema and accounting tests
2. Worker typecheck and runtime tests

Job دوم Node 22 را نصب می‌کند، dependencyها را نصب می‌کند، Cloudflare type generation، TypeScript typecheck و `npm test` را اجرا می‌کند و در پایان اطمینان می‌یابد deploy همچنان مسدود است.

مسیر `docs/architecture/**` در path filters مربوط به pull_request و push وجود دارد. بنابراین تغییر مستندات معماری طبق تعریف فعلی باید مشمول trigger مسیر باشد؛ اما این مشاهده علت نبودن run برای SHA مربوط به PR113 را تعیین نمی‌کند. احتمال‌هایی مانند تنظیمات repository، وضعیت Actions، رفتار branch/base یا فیلترهای دیگر باید با داده واقعی Actions بررسی شوند و نباید حدس زده شوند.

Workflow فقط `workflow_dispatch` را نیز ارائه می‌کند؛ اجرای دستی آن مجوز مستقلی می‌خواهد و در این مرحله انجام نشده است.

## ۳. موجودی تست‌های مرتبط

### ۳.۱ `test/data-plane-source-lifecycle.test.ts`

هفت تست اصلی در فایل دیده شد:

- Enrollment اتمیک پس از Ed25519 Challenge معتبر؛
- idempotency برای Enrollment و completion؛
- رد nonce جایگزین یا امضای نامعتبر؛
- Rotation و حفظ کلید قبلی به‌صورت verify-only؛
- Revoke کلیدها و Source در یک D1 batch؛
- رقابت هم‌زمان در completion و یکتایی eventها؛
- Revoke کردن Source در حال provisioning و Challenge/Key معلق.

این تست‌ها مستقیماً توابع Lifecycle را import و فراخوانی می‌کنند. همچنین برای fixture و بررسی رفتار DB، D1 را مستقیماً query و در برخی سناریوها مستقیماً update می‌کنند. این دسترسی مستقیم در test code است و نباید با Production writer اشتباه شود.

**شکاف:** تست‌ها در snapshot فعلی Authorization Context اجباری یا permission/scope را به‌عنوان شرط فراخوانی آزمایش نمی‌کنند؛ چون API فعلی توابع Lifecycle چنین Context اجباری‌ای ندارد.

### ۳.۲ `test/data-plane-source-enrollment-e2e.test.ts`

یک سناریوی E2E بررسی شد: صدور Challenge در D1، دریافت امضای Worker از طریق fetch و فعال‌سازی Source.

این تست integration مسیر enrollment و امضای Worker را پوشش می‌دهد، نه authorization مدیریتی caller را.

### ۳.۳ Provisioner Challenge tests

در فایل‌های زیر سناریوهای امنیتی مربوط به endpoint و handler وجود دارند:

- `test/data-plane-provisioner-challenge-entrypoint-security.test.ts`
- `test/data-plane-provisioner-challenge-handler.test.ts`
- `test/data-plane-provisioner-challenge-runtime.test.ts`

موارد مشاهده‌شده شامل replay، امضای نامعتبر، Secret binding مفقود، تغییر body پس از امضا، unavailable بودن replay store، mismatch در Source/Key version، اندازه درخواست و route/method نامعتبر است.

این تست‌ها برای Provisioner Challenge endpoint مفیدند، اما جایگزین Lifecycle Command Authorization نیستند و عملیات Enrollment/Rotation/Revoke را از طریق یک Authorization Context مدیریتی آزمایش نمی‌کنند.

### ۳.۴ Worker challenge signer

`test/data-plane-worker-challenge-signer.test.ts` چهار سناریو دارد: امضای Challenge دقیق با کلید non-extractable، رد ورودی malformed/non-canonical، رد کلید با usage نامناسب و پشتیبانی از Rotation.

این تست‌ها صحت signer را پوشش می‌دهند، نه اختیار مدیریتی دارنده کلید.

## ۴. ارزیابی امکان AST Guard بدون dependency جدید

TypeScript به‌صورت dependency مستقیم موجود است؛ پس طرح اولیه این است که یک اسکریپت مستقل Node/TypeScript با Compiler API، source fileهای `src/**/*.ts` را parse کند.

### ۴.۱ Guard برای callerها

Guard باید حداقل این موارد را تشخیص دهد:

- import named و aliased از چهار تابع Lifecycle؛
- namespace import و property access؛
- re-export و barrel module؛
- فراخوانی مستقیم و aliasهای محلی قابل‌ردیابی؛
- dynamic import و importهای محاسبه‌شده؛
- callerهای جدید در route، Telegram، customer-facing و handlerهای عمومی.

فقط چک‌کردن متن import کافی نیست. در عین حال، AST تک‌فایلی تمام aliasهای بین‌فایلی، reflection یا dispatch پویا را اثبات نمی‌کند. در موارد غیرقابل‌تحلیل، Guard باید fail closed یا دست‌کم شکست نیازمند بازبینی تولید کند؛ نه اینکه مسیر را خودکار مجاز بداند.

### ۴.۲ Guard برای D1 writerها

چهار جدول حساس:

- `data_plane_source_instances`
- `data_plane_signing_keys`
- `data_plane_key_challenges`
- `data_plane_source_events`

در snapshot ممیزی قبلی، writer اجرایی این جداول در `src/services/data-plane-source-lifecycle.ts` متمرکز بود. Guard باید SQL literal/template و الگوهای `prepare`، `batch` و wrapperهای repository را بررسی کند و مسیر مجاز را به فایل/ماژول مشخص محدود کند.

Guard ساده‌ای که هر متن SQL در کل مخزن را ممنوع کند نادرست است: تست‌ها برای fixture و assertion به D1 مستقیم نیاز دارند. دامنه Production writer guard باید `src/` باشد و تست‌های `test/` در قاعده مجزای test-only قرار گیرند.

### ۴.۳ محدودیت‌های ضروری

AST Guard به‌تنهایی موارد زیر را به‌طور کامل حل نمی‌کند:

- SQL ساخته‌شده با string concatenation یا helperهای غیرقابل‌ردیابی؛
- import یا module loading پویا؛
- reflection و dispatch بر اساس رشته؛
- re-exportهای چندمرحله‌ای و dependencyهای تولیدشده؛
- دسترسی غیرمستقیم از helperهای عمومی؛
- runtime code خارج از TypeScriptهای بررسی‌شده.

بنابراین Guard باید با تست Runtime، جست‌وجوی مکمل متنی، مرز ماژولی، و بازبینی allowlist ترکیب شود. AST ابزار پیشگیری از regressions است، نه گواه اثبات امنیت کامل.

## ۵. شکاف‌های آزمون که هنوز باید ساخته شوند

| حوزه | وضعیت فعلی مشاهده‌شده | آزمون موردنیاز |
|---|---|---|
| Authentication Context | در API فعلی اجباری نیست | missing/forged/invalid context |
| Permission | ماتریس اجرایی در Lifecycle دیده نشد | permission allow/deny |
| Scope | enforce شدن scope caller در API فعلی اثبات نشد | Provider/Worker/Source cross-scope |
| Principal | Actor فیلد ورودی و پیش‌فرض دارد | source_key/customer/Telegram denial |
| Fencing | در API فعلی Lifecycle ورودی مشخصی برای fencing دیده نشد | stale epoch/generation |
| No-mutation | چند رد ورودی و Challenge آزموده شده | snapshot چهار جدول پیش/پس از رد auth |
| Cross-system effects | در تست Lifecycle اثبات جامع ندارد | هیچ Gate/Grant/Quota/Coordinator effect |
| Journal recovery | idempotency فعلی بخشی از عملیات را پوشش می‌دهد | lost response، uncertain و readback |
| CI guard | guard اختصاصی مشاهده نشد | AST fixtures و fail-closed cases |

این جدول وضعیت مشاهده‌شده در snapshot است، نه ادعای ممیزی کامل تمام مسیرهای Runtime یا تمام مخزن.

## ۶. ترتیب اجرایی پیشنهادی پس از تصویب جداگانه

1. ابتدا قرارداد Authorization Context و adapter نهایی شود؛ بدون آن تست واقعی authorization قابل پیاده‌سازی نیست.
2. تست‌های unit برای verifier و policy نوشته شوند.
3. تست‌های service integration برای صفر mutation در D1 اضافه شوند.
4. تست route برای رد public/Telegram و کنترل مسیرهای داخلی اضافه شود.
5. AST Guard به‌صورت اسکریپت مستقل و با fixtureهای مثبت/منفی ساخته شود.
6. Guard به required CI افزوده شود.
7. کل CI روی SHA مشخص اجرا و jobها جداگانه بررسی شوند.

هیچ‌یک از مراحل بالا در این ممیزی اجرا نشده‌اند.

## ۷. نکته مهم درباره وضعیت CI PR113

برای head SHA ثبت‌شده PR113، فهرست Workflow runs خالی برگشت. در عین حال، workflow موجود path filter مستندات معماری را شامل می‌شود. بنابراین نتیجه فعلی فقط این است: **برای SHA بررسی‌شده run قابل مشاهده نبود؛ علت مشخص نشده است.**

پیش از هر تغییر CI باید بررسی read-only این موارد انجام شود:

- وضعیت فعال بودن GitHub Actions در repository؛
- workflowهای فعال در base branch PR؛
- check suites و commit statuses همان SHA؛
- اینکه PR به علت path filter، workflow configuration یا policy دیگری skip شده یا اصلاً event دریافت نکرده است؛
- وجود یا نبود required checkهای منتظر/غایب.

نباید برای رفع این ابهام workflow را بی‌دلیل تغییر داد یا اجرای دستی را به‌عنوان CI موفق گزارش کرد.

## ۸. نتیجه و گیت بعدی

**نتیجه:** پروژه ابزارهای موجود کافی برای شروع پیاده‌سازی تست و AST Guard را دارد و به dependency جدید نیاز قطعی مشاهده نشد. اما پیش‌نیاز اصلی هنوز حل نشده است: Authorization Context و adapter معتبر در Runtime وجود ندارند یا در snapshot بررسی‌شده enforce نشده‌اند.

گام بعدی مناسب، تکمیل ممیزی read-only وضعیت GitHub Actions/check suites و سپس طراحی دقیق مرز AST Guard با fixtureهای نقض‌کننده است. این کار همچنان مستندسازی/ممیزی است.

پیش از تغییر تست اجرایی، اسکریپت Guard یا workflow، باید مجوز اجرای جداگانه و قرارداد Runtime مربوطه تصویب شود.

**وضعیت ایمنی:** هیچ کد اجرایی، تست، dependency، workflow، DDL، Migration، Binding، Secret، Route، Scheduler، Cloudflare resource، Deployment یا Production activation تغییر نکرده است.
