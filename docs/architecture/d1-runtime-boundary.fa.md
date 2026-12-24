# مرز اتصال D1 در محیط اجرایی VIRAN

## وضعیت فعلی

- Bindingهای `DB`، `PRODUCTION_MIGRATION_DB` و `SERVICE_TEST_DB` فقط در Wrangler environment به نام `test` تعریف شده‌اند.
- `DB` به دیتابیس آزمایشی مستقل `viran-d1-compat-test` اشاره می‌کند، اما به‌دلیل `remoteBindings = false` تست‌ها از نسخه محلی Miniflare استفاده می‌کنند.
- `PRODUCTION_MIGRATION_DB` و `SERVICE_TEST_DB` شناسه‌های رزروشده local-only دارند و در حساب Cloudflare وجود ندارند؛ هر دو فقط برای اجرای migration و آزمون Domain Service در Miniflare هستند.
- Vitest با `wrangler.environment = "test"` و `remoteBindings = false` از شبیه‌سازی محلی Miniflare استفاده می‌کند.
- اجرای تست‌ها نباید به D1 راه‌دور متصل شود و نباید داده‌های دیتابیس Cloudflare را تغییر دهد.
- پیکربندی پیش‌فرض Worker هیچ D1 binding ندارد؛ Production نیز هنوز هیچ binding یا migration ندارد.

## قرارداد لایه داده

- دسترسی D1 فقط از طریق binding تزریق‌شده انجام می‌شود؛ هیچ Cloudflare REST API token در Worker وجود ندارد.
- Queryها باید از prepared statement و پارامترهای bind‌شده استفاده کنند.
- عملیات چندمرحله‌ای اتمیک باید از `DB.batch([...])` استفاده کنند؛ تراکنش دستی SQL در D1 مجاز نیست.
- هیچ‌یک از فایل‌های `*.draft.sql` در این مرحله به‌عنوان migration اجرایی تلقی نمی‌شوند.
- پیش از ساخت migration نسخه‌دار، دامنه‌های هویت، تجارت، مالی، مصرف و ظرفیت باید در یک schema نهایی ادغام و از ابتدا روی دیتابیس محلی تازه آزمایش شوند.

## ممنوعیت‌های استقرار

- `wrangler deploy` اجرا نشده و نباید در CI اجرا شود.
- اجرای `wrangler d1 execute --remote`، `--remote` در Wrangler dev، یا هر عملیات نوشتن روی دیتابیس راه‌دور خارج از این مرحله است.
- دیتابیس آزمایشی موجود صرفاً برای شناسایی binding در پیکربندی تست ذکر شده است؛ Vitest باید فقط از نسخه محلی Miniflare استفاده کند.
- Production D1 و Worker عملیاتی هنوز ایجاد یا متصل نشده‌اند.
- آزمون تعلیق اشتراک و RBAC از `SERVICE_TEST_DB` محلی جداگانه استفاده می‌کند؛ هیچ Role grant آزمایشی به دیتابیس Cloudflare ارسال نمی‌شود.
