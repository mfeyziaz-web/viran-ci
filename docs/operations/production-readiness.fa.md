# چک‌لیست آماده‌سازی محیط عملیاتی VIRAN

**وضعیت:** طراحی آماده؛ هیچ منبع Production ساخته یا Deploy نشده است.  
**شاخه مرجع:** `develop`

## مرز ایمنی حساب Cloudflare

محیط عملیاتی باید با منابع کاملاً جدید و نام‌های اختصاصی VIRAN ساخته شود. هیچ Worker، D1، KV، R2، Durable Object، Zone، Route، Domain، Secret یا Binding موجود در حساب برای این پروژه قابل استفاده نیست.

منابع موجود حساب، از جمله دیتابیس آزمایشی `viran-d1-compat-test`، نباید به‌عنوان دیتابیس Production استفاده یا تغییر داده شوند. دیتابیس آزمایشی فقط برای تست Miniflare/سازگاری باقی می‌ماند.

- [x] طرح زیرساخت مستقل Cloudflare، جداسازی Control Plane از VPN Data Plane، منابع آغازین و برآورد هزینه ۷ دسامبر ۲۰۲۶ مستند شد؛ هیچ منبعی ساخته یا تغییر داده نشد. جزئیات: [طرح زیرساخت Cloudflare](../architecture/cloudflare-infrastructure-plan.fa.md).

- [x] تصمیم فازبندی ثبت شد: Gateway واقعی و WireGuard به فاز بعد موکول شدند؛ قرارداد مستقل Provider بدون ایجاد Gateway مستند شد: [Gateway Provider](../architecture/gateway-provider-contract.fa.md).

## منابع هدف (هنوز ایجاد نشده‌اند)

| نوع | نام پیشنهادی | وضعیت |
|---|---|---|
| Worker | `viran-worker-production` | ایجاد نشده |
| D1 | `viran-d1-production` | ایجاد نشده |
| D1 binding | `DB` در محیط Production | تنظیم نشده |
| Secret | `TELEGRAM_BOT_TOKEN` | تنظیم نشده |
| Cron Trigger | پس از تأیید سیاست اجرا | غیرفعال |
| Route / Custom Domain | پس از تعیین دامنه مستقل | تنظیم نشده |

شناسه D1 و سایر شناسه‌های Cloudflare تا زمان ایجاد واقعی نباید حدس زده یا در پیکربندی ثبت شوند.

## ترتیب راه‌اندازی امن

### مرحله ۱ ـ آماده‌سازی طرح پایگاه داده

- [ ] مرور نهایی DDLهای draft و حذف وابستگی به داده‌های probe و fixture.
- [x] ایجاد migration اولیه نسخه‌دار `migrations/0001_initial_schema.sql` از DDL یکپارچه؛ آزمون برابری بدنه migration با DDL draft در SQLite موفق است.
- [x] اجرای migration روی D1 محلی Miniflare و بررسی جدول‌های اصلی، permission seed و Triggerهای حیاتی موفق شد.
- [x] CI Runtime شماره ۶۲ موفق شد.
- [x] CI شماره ۶۵ سبز شد؛ Typecheck و تمام آزمون‌های Runtime موفق بودند.
- [x] جداول RBAC و seed مجوز `worker.failover.notify` در Migration اولیه یکپارچه شده‌اند.
- [x] Migration مستقل `0002_seed_human_roles.sql` چهار نقش تأییدشده را ایجاد می‌کند؛ هیچ Role-Permission grant در آن وجود ندارد و آزمون Miniflare این جداسازی را بررسی می‌کند.
- [x] Migration مستقل `0003_seed_scoped_operation_permissions.sql` دو مجوز انتقال وضعیت عملیاتی سفارش/اشتراک را به کاتالوگ اضافه می‌کند؛ هیچ Role grant ایجاد نمی‌کند.
- [x] آزمون Miniflare وجود دقیق این دو Permission و صفر بودن grantهای آن‌ها را بررسی می‌کند.
- [x] Migration مستقل `0004_subscription_transition_guards.sql` گراف مجاز وضعیت اشتراک را enforce می‌کند و تعلیق/فعال‌سازی مجدد را به Audit، حفظ سهمیه و پیش‌نیازهای Lease/Credential/Worker/Capacity مشروط می‌کند.
- [x] آزمون‌های SQLite برای انتقال‌های ممنوع، تعلیق بدون خاموش‌سازی دسترسی، الزام Audit و عدم تغییر سهمیه، و فعال‌سازی مجدد بدون مسیر سرویس سالم اضافه شدند.
- [x] شمارش مورد انتظار Schema پس از Migration جدید: ۳۵ جدول، ۵۲ ایندکس و ۶۶ Trigger.
- [x] Domain Service تعلیق اشتراک با RBAC، idempotency، Audit و D1 batch اتمیک اضافه شد؛ تست‌ها از D1 محلی جداگانه استفاده می‌کنند و هیچ Role grant یا Endpoint عملیاتی ایجاد نشده است.
- [x] Domain Service شروع Provisioning سفارش `paid → provisioning` با RBAC، تأیید سند خرید posted، الزام Outbox موجود، Audit و idempotency اضافه شد؛ از درج تکراری Outbox جلوگیری می‌کند.
- [x] آزمون‌های سرویس انتقال سفارش تکمیل شد؛ CI Runtime شماره ۹۳ در commit `da3f4ea24635cafe2efcedb2631ad49e3f4d94b0` موفق شد (Typecheck و ۴۳ آزمون در ۱۱ فایل).
- [x] CI Runtime شماره ۸۶ موفق: Typecheck و ۴۰ آزمون Runtime در ۱۰ فایل.
- [x] CI Schema شماره ۹۱ موفق: ۳۸ آزمون SQLite شامل انتقال اشتراک، کنترل RBAC و گزارش دیرهنگام Usage.
- [x] ماتریس نهایی Permissionها و Role grantها با تأیید مالک در Migration `0005_seed_approved_role_permission_grants.sql` ثبت شد؛ ۳۱ مجوز در کاتالوگ و ۵۲ انتساب نقش ایجاد می‌شود.
- [x] مجوز `worker.failover.notify` طبق ماتریس مصوب فقط به نقش‌های `admin` و `operator` اعطا می‌شود؛ این مجوز صرفاً دریافت اعلان است.
- [x] بازبینی قرارداد bootstrap مدیر اولیه با Schema واقعی و RBAC مصوب؛ جزئیات اعتبارسنجی webhook، سه Secret مجزا، قفل singleton و سناریوهای rollback/concurrency در سند امنیتی ثبت شد.
- [x] handler مسیر `POST /telegram/webhook` و سرویس اتمیک bootstrap پیاده‌سازی شدند؛ تست‌ها فقط از D1 محلی و fetch ساختگی استفاده می‌کنند.
- [x] Migration 0006 برای وضعیت singleton و قفل اتمیک bootstrap اضافه شد؛ آزمون‌های قفل، جلوگیری از مدیر دوم، جلوگیری از اجرای مجدد و rollback موفق شدند.
- [x] تعریف و پیاده‌سازی handler وبهوک و سرویس اجرایی bootstrap طبق قرارداد امنیتی؛ هیچ webhook یا مدیر واقعی ایجاد نشده است.
- [x] اجرای Migration روی D1 محلی تازه؛ بررسی جداول اصلی، permission seed و Triggerهای حیاتی موفق.
- [x] CI شماره ۶۵: شمارش ۳۵ جدول، ۵۲ ایندکس و ۶۳ Trigger و آزمون رد Foreign Key نامعتبر موفق شد.
- [x] ممیزی ساختاری اولیه: ۳۵ جدول، ۵۲ ایندکس و ۶۳ Trigger؛ هیچ مرجع FK به جدول ناموجود، نام تکراری یا دستور DROP/ALTER/ATTACH در migration نیست.
- [x] Binding دیتابیس محلی Migration با UUID رزروشده و نام صریح local-only تنظیم شد؛ این شناسه به هیچ دیتابیس حساب Cloudflare اشاره نمی‌کند.
- [x] آزمون CI شمارش اشیای Schema و enforce شدن Foreign Key در دیتابیس محلی Migration.

**گیت:** تا زمانی که migrationهای Production از DDL draft جدا و تست نشده‌اند، D1 عملیاتی ساخته یا متصل نشود.

### مرحله ۲ ـ ایجاد منابع تازه

- [ ] ایجاد D1 مستقل با نام `viran-d1-production`.
- [ ] ثبت شناسه واقعی برگشتی از Cloudflare؛ هرگز از شناسه دیتابیس آزمایشی استفاده نشود.
- [ ] ایجاد Worker مستقل با نام `viran-worker-production`.
- [ ] اتصال فقط D1 تازه به binding با نام `DB`.
- [ ] عدم افزودن Zone، Route یا دامنه‌ای که قبلاً در حساب وجود دارد.

ایجاد منابع تنها پس از بررسی هزینه و دریافت تأیید کاربر انجام می‌شود. هیچ عملیات حذف، جایگزینی یا تغییر روی منابع قبلی مجاز نیست.

### مرحله ۳ ـ Secret و RBAC

قفل دیتابیسی bootstrap در Migration 0006، handler وبهوک و سرویس ایجاد مدیر پیاده‌سازی و در D1 محلی آزموده شده‌اند. فعال‌سازی واقعی همچنان به منابع مستقل تازه و تأیید جداگانه نیاز دارد. جزئیات فنی در [سند راه‌اندازی مدیر اولیه](../security/initial-admin-bootstrap-contract.fa.md) و مراحل عملیاتی در [Runbook فعال‌سازی Telegram](./telegram-bootstrap-activation-runbook.fa.md) ثبت شده است.

- [ ] دریافت توکن واقعی ربات از کاربر از مسیر امن؛ توکن نباید در Git، فایل پیکربندی یا پیام‌های لاگ قرار گیرد.
- [ ] ثبت Secret با نام `TELEGRAM_BOT_TOKEN` فقط روی Worker Production تازه.
- [ ] ثبت Secret مستقل `TELEGRAM_WEBHOOK_SECRET` فقط روی Worker Production تازه.
- [ ] ثبت Secret `VIRAN_BOOTSTRAP_ADMIN_TELEGRAM_ID` فقط روی Worker Production تازه.
- [x] ماتریس Role/Permission با Migration `0005_seed_approved_role_permission_grants.sql` تکمیل شد؛ آزمون CI جداسازی مالی و تعداد grantهای هر نقش را بررسی می‌کند.
- [x] پیاده‌سازی bootstrap یک‌بارمصرف مدیر اولیه طبق قرارداد امنیتی؛ آزمون rollback هویت تکراری و اجرای هم‌زمان سبز است.
- [x] grant اعلان Failover فقط برای `admin` و `operator` در Migration شماره ۰۰۰۵ ثبت شده است.
- [x] آزمون اینکه کاربر غیرفعال، نقش لغوشده یا انتساب منقضی‌شده گیرنده اعلان نشود؛ تست `worker-failover-notification-recipients` هر سه حالت و انقضای دقیق در لحظه ارزیابی را پوشش می‌دهد.
- [ ] عدم ارسال پیام واقعی تا تأیید آزمون و دریافت اجازه صریح.

توکن نباید در این مخزن یا در فایل‌های تست قرار گیرد. تست‌ها باید همچنان از fetch ساختگی استفاده کنند.

### مرحله ۴ ـ زمان‌بندی و مشاهده‌پذیری

- [ ] انتخاب فاصله Cron بر اساس نرخ رویداد و محدودیت‌های پلن، نه با فرض اولیه.
- [ ] فعال‌کردن Cron فقط در محیط Production تازه.
- [ ] تعیین سقف رویداد در هر اجرا و کنترل retry/dead-letter.
- [ ] پایش خطاها بدون ثبت توکن، chat ID، payload حساس یا اطلاعات هویتی.
- [ ] آزمون توقف امن در نبود DB، Secret یا گیرنده مجاز.
- [ ] آزمون بازیابی lease منقضی‌شده و جلوگیری از تأیید تحویل توسط claim غیرمالک.

تا پیش از تکمیل مراحل بالا، Cron در `wrangler.jsonc` تعریف نمی‌شود و handler زمان‌بندی‌شده بدون binding/Secret عمداً هیچ کاری انجام نمی‌دهد.

## معیار پذیرش قبل از اولین Deploy

1. CI شامل Typecheck، آزمون Worker و آزمون‌های schema سبز باشد.
2. migrationهای Production نسخه‌دار و مستقل از fixtureها باشند.
3. D1 Production کاملاً تازه و شناسه آن از خروجی واقعی ایجاد منبع دریافت شده باشد.
4. فقط Worker جدید به D1 جدید متصل باشد.
5. Secret در مخزن یا لاگ وجود نداشته باشد.
6. مدیر اولیه و permission grant قابل ممیزی باشند.
7. سیاست Cron و هزینه احتمالی مشخص و تأیید شده باشد.
8. هیچ منبع قدیمی حساب Cloudflare در diff یا عملیات استقرار هدف قرار نگیرد.

## وضعیت فعلی

- [x] handler زمان‌بندی‌شده در کد Worker اضافه شده است.
- [x] handler در نبود DB یا Secret از اجرا خارج می‌شود.
- [x] Dispatcher گیرندگان را از RBAC می‌خواند و در نبود گیرنده صف را Claim نمی‌کند.
- [x] CI نسخه فعلی سبز شد؛ اجرای عمومی `51575314723` در ۲۴ دسامبر ۲۰۲۶ با موفقیت کامل پایان یافت: تست‌های SQLite، Typecheck، Migration integration، تمام تست‌های Runtime Worker و گیت نهایی موفق شدند.
- [ ] migrationهای Production از DDLهای draft ساخته و ممیزی نهایی شوند.
- [x] Migration RBAC شماره ۰۰۰۵ و آزمون‌های grant به مخزن اضافه شدند؛ CI شماره ۹۸ در commit `eb1bfae421294d9015d714322417da2604491889` موفق شد: Typecheck و ۴۵ آزمون Runtime در ۱۱ فایل همگی پاس شدند.
- [ ] D1 و Worker مستقل Production ایجاد شوند.
- [ ] Secret و مدیر اولیه با مجوز محدود تنظیم شوند.
- [ ] Cron با زمان‌بندی تأییدشده فعال شود.
- [ ] اولین Deploy فقط پس از عبور از تمام گیت‌های بالا انجام شود.

**یادآوری:** ثبت این سند به‌معنای ساخت منبع، تنظیم Secret، فعال‌سازی Cron یا Deploy نیست.

- [x] Migration شماره ۰۰۰۶ و آزمون‌های اولیه bootstrap به مخزن اضافه شدند؛ CI شماره ۱۰۷ موفق شد: Typecheck و ۵۰ آزمون Runtime در ۱۲ فایل پاس شدند.
- [x] handler وبهوک و سرویس bootstrap اضافه شدند؛ CI شماره ۱۱۷ موفق شد: Typecheck و ۵۶ آزمون Runtime در ۱۳ فایل پاس شدند.
- [x] آزمون rollback هویت تکراری و سخت‌سازی Secret اضافه شد؛ CI شماره ۱۱۹ در commit `b999f52` موفق شد: Typecheck و ۵۷ آزمون Runtime در ۱۳ فایل پاس شدند.
- [x] Runbook فعال‌سازی امن مدیر اولیه Telegram تهیه شد؛ فقط دستور کار است و هیچ Secret یا منبع Production ایجاد نمی‌کند.
- [x] دستور `npm run deploy` با قفل اجرایی مسدود شد؛ CI نیز مسدودبودن آن را بررسی می‌کند. دستور `npm run deploy:dry-run` فقط برای پیش‌نمایش build است و منبع Cloudflare ایجاد نمی‌کند.
- [ ] ثبت Secretها، ایجاد منابع Production تازه، ثبت webhook واقعی و Deploy همچنان متوقف و نیازمند تأیید صریح جداگانه است. هیچ منبع Production تغییر نکرده است.
