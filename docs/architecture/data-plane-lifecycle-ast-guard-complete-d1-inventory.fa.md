# ممیزی کامل موجودی D1 و SQL در src برای AST Guard

## وضعیت و دامنه

- مخزن: `mfeyziaz-web/viran-ci`
- مبنای ممیزی: commit `159ffc9ea9dd277e843715432519d31dc8f12d3c` در شاخه PR115
- موجودی درخت Git: ۹۳ فایل اجرایی `ts/js` زیر `src/`
- هر ۹۳ فایل در این مرور خوانده و از نظر الگوهای API و نام جدول‌های محافظت‌شده بررسی شدند.
- این کار ممیزی ایستا و متنی است؛ نه AST کامل، نه تحلیل جریان داده و نه اثبات رفتار زمان اجرا. بنابراین ادعای «نبود هر نوع SQL پویا/بازتابی» از آن نتیجه نمی‌شود.

## نتیجه اصلی

۱. دسترسی D1 در پروژه به یک Wrapper مرکزی محدود نیست. چندین سرویس مستقیماً از `D1Database.prepare()`، `D1PreparedStatement.bind()` و متدهای اجرای نتیجه استفاده می‌کنند؛ همچنین ساخت آرایه Statement و اجرای `D1Database.batch()` دیده می‌شود. Guard باید این مسیرها را در کل `src/` تحلیل کند، نه فقط یک Repository مرکزی.

۲. سه فایل Durable Object از `ctx.storage.sql.exec()` یا `this.ctx.storage.sql.exec()` استفاده می‌کنند:
- `src/providers/worker-native/connection-coordinator-do.ts`
- `src/providers/worker-native/provisioner-replay-do.ts`
- `src/providers/worker-native/quota-ledger-do.ts`

این‌ها SQL داخلی SQLite در Durable Object هستند، نه D1. Type Checker باید نوع گیرنده را تشخیص دهد؛ صرف نام متد `exec` نباید این دسترسی‌ها را D1 تلقی کند. این تفکیک به معنی معافیت این DOها از سیاست مستقل تغییر Schema/Writer نیست.

۳. `src/platform/d1.ts` یک بررسی سلامت ساده با `SELECT 1 AS ok` دارد؛ Wrapper عمومی برای دسترسی D1 نیست.

۴. دسترسی‌های D1 در سرویس‌های متعدد پراکنده‌اند. نمونه‌های روشن شامل صدور و بازیابی Credential، ثبت Account، عملیات Deployment/Resource/Version، ورودی Provisioning، دفتر ثبت Provisioning، Outbox/Projection مربوط به Quota، تغییرات اپراتوری، کیف پول، هویت Telegram و Failover است.

## فایل‌های دارای الگوی مستقیم D1

در مرور الگوهای `prepare/batch/bind`، این ۳۴ فایل دارای دسترسی مستقیم یا ساخت Statement مربوط به D1 دیده شدند:

- `src/platform/d1.ts`
- `src/services/active-credential-issuance.ts`
- `src/services/active-credential-resolver.ts`
- `src/services/admin-bootstrap.ts`
- `src/services/cloudflare-account-registration.ts`
- `src/services/cloudflare-worker-deployment-reconciliation.ts`
- `src/services/cloudflare-worker-deployment.ts`
- `src/services/cloudflare-worker-resource-provisioning.ts`
- `src/services/cloudflare-worker-resource-reconciliation.ts`
- `src/services/cloudflare-worker-version-reconciliation.ts`
- `src/services/cloudflare-worker-version-upload.ts`
- `src/services/commerce-credential-intent-store.ts`
- `src/services/commerce-provisioning-intake.ts`
- `src/services/commerce-provisioning-job-runner.ts`
- `src/services/data-plane-provisioning-journal.ts`
- `src/services/data-plane-source-lifecycle.ts`
- `src/services/data-plane-usage-ingestion.ts`
- `src/services/data-plane-usage-pinned-key.ts`
- `src/services/order-operator-transitions.ts`
- `src/services/product-catalog.ts`
- `src/services/quota-ledger-outbox-dispatcher.ts`
- `src/services/quota-ledger-outbox-projection.ts`
- `src/services/quota-ledger-provisioning.ts`
- `src/services/quota-outbox-scheduler.ts`
- `src/services/subscription-operator-transitions.ts`
- `src/services/telegram-customer-identity.ts`
- `src/services/telegram-wallet-queries.ts`
- `src/services/wallet-checkout.ts`
- `src/services/wallet-deposits.ts`
- `src/services/worker-failover-notification-recipients.ts`
- `src/services/worker-failover-outbox.ts`
- `src/services/worker-failover.ts`
- `src/services/worker-infrastructure-operations.ts`
- `src/services/worker-infrastructure-reconciliation-scheduler.ts`

این فهرست یک فهرست الگوی مشاهده‌شده در Snapshot است؛ برای پیاده‌سازی Guard باید تشخیص نوع D1 با Type Checker انجام شود تا مواردی که فقط از نظر متنی شبیه‌اند اشتباه طبقه‌بندی نشوند.

## جدول‌های حساس Lifecycle

چهار جدول تحت حفاظت عبارت‌اند از:

- `data_plane_source_instances`
- `data_plane_signing_keys`
- `data_plane_key_challenges`
- `data_plane_source_events`

در مرور کامل این Snapshot:

- عملیات D1 مربوط به تغییر Lifecycle این چهار جدول در `src/services/data-plane-source-lifecycle.ts` متمرکز است؛ این همان ماژول مجاز پیشنهادی برای allowlist دقیق Guard است.
- `src/services/data-plane-usage-pinned-key.ts` از طریق Query به `data_plane_source_instances` و `data_plane_signing_keys` دسترسی خواندنی دارد؛ این مورد نباید به‌اشتباه به‌عنوان Writer تلقی شود.
- برای سایر فایل‌های اجرایی بررسی‌شده، Writer مستقیم این چهار جدول مشاهده نشد.
- این نتیجه درباره Snapshot و الگوهای قابل مشاهده است؛ جایگزین AST/type-aware Guard و تست منفی برای import/re-export/dynamic import یا SQL پنهان‌شده در helperها نیست.

## الزامات پیاده‌سازی AST Guard که از ممیزی تأیید می‌شوند

۱. Program باید با `tsconfig.json` واقعی ساخته شود؛ هرچند تست‌ها نیز در Program حضور دارند، گزارش تخلف Production فقط باید فایل‌های canonical زیر `src/` را هدف بگیرد.

۲. تشخیص D1 باید type-aware باشد. `D1Database.prepare/batch` و `D1PreparedStatement` از `SqlStorage.exec` در Durable Object تفکیک شوند.

۳. تشخیص اجرا فقط به `.run()` محدود نشود. DML ممکن است از مسیرهای `.first()` یا `.all()` نیز اجرا شود؛ همچنین Statement می‌تواند ابتدا در متغیر/آرایه ساخته و بعد به `batch()` داده شود.

۴. تحلیل باید ساخت Statement در متغیرها، آرایه‌ها، `push()`، helper/factoryها و فراخوانی `batch()` را دنبال کند. الگوی خطی `prepare(...).run()` به‌تنهایی کافی نیست.

۵. SQL literal و template literal باید بررسی شوند. SQL پویا یا قابل تحلیل ناقص، aliasهای حل‌نشده، receiver ناشناخته و الگوهای غیرقابل طبقه‌بندی باید به‌عنوان مورد نیازمند بررسی/شکست بسته گزارش شوند؛ نه اینکه بی‌صدا مجاز تلقی شوند.

۶. چهار جدول Lifecycle باید در تمام شکل‌های DML (از جمله INSERT/UPDATE/DELETE/REPLACE و دستورات ترکیبی پشتیبانی‌شده) محافظت شوند. تشخیص جدول نباید به محل فراخوانی متد محدود شود.

۷. import نام‌دار، alias، namespace import، re-export، dynamic import و reference/call مستقیم به چهار تابع حساس باید در Guard پوشش داده شوند. Allowlist فقط مسیر دقیق `src/services/data-plane-source-lifecycle.ts` باشد؛ مجوز ماژول نباید به importers دیگر سرایت کند.

۸. SQL مستقیم در `test/` باید از گزارش Writerهای Production جدا باشد؛ اما تست‌های مثبت/منفی باید ثابت کنند Guard برای کد Production و مسیرهای ممنوع واقعاً fail می‌شود.

۹. گزارش Guard نباید Secret، کلید خصوصی، UUID خام مشتری یا محتوای Credential را چاپ کند. خروجی باید deterministic و برای CI قابل مقایسه باشد.

۱۰. Guard ایستا به‌تنهایی Authorization Context زمان اجرا را اثبات نمی‌کند. تست‌های مجزای Lifecycle Authorization، بررسی عدم اثر جانبی و کنترل مسیرهای فراخوانی همچنان لازم‌اند.

## محدودیت‌ها و موارد باز

- این ممیزی متنی است و AST واقعی اجرا نشده است.
- بررسی همه ۹۳ فایل پوشش Snapshot را کامل می‌کند، اما عدم استفاده از reflection، dynamic code، SQL ساخته‌شده در runtime یا ورودی‌های غیرقابل تحلیل را اثبات نمی‌کند.
- فهرست ۳۴ فایل، فایل‌های دارای الگوهای مستقیم D1 است؛ فایل‌های فاقد این الگوها همچنان باید در AST Program باقی بمانند تا import/callهای غیرمستقیم و تغییرات آینده دیده شوند.
- وجود SQL در DOها نیازمند سیاست Schema/Writer جداگانه است و نباید با D1 Lifecycle allowlist مخلوط شود.
- هنوز Guard پیاده‌سازی نشده، تستی اضافه نشده و Workflow تغییر نکرده است.

## وضعیت ایمنی تغییرات

این تغییر فقط مستندات ممیزی است. هیچ Runtime code، Test، Dependency، Workflow، DDL/Migration، Binding، Secret، Route، Scheduler، Cloudflare Resource یا Deployment تغییر نکرده است. این مستند مجوز اجرای Guard، تغییر Schema یا ادغام PR نیست.
