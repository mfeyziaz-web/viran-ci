# قرارداد انتقال وضعیت سفارش و تعلیق/فعال‌سازی اشتراک

**وضعیت:** قرارداد طراحی مصوب؛ سرویس تعلیق اشتراک و شروع Provisioning سفارش پیاده‌سازی شده‌اند؛ سرویس فعال‌سازی مجدد هنوز باقی است.  
**دامنه:** انتقال‌های عملیاتی Operator برای سفارش و اشتراک.  
**محدودیت:** این سند مجوز Role ایجاد نمی‌کند و هیچ Endpoint یا Worker عملیاتی را فعال نمی‌کند.

## 1. اصول امنیتی

- RBAC در Domain Service بررسی می‌شود؛ Trigger دیتابیس جایگزین احراز هویت یا مجوز نیست.
- Operator فقط مجوزهای مستقل `commerce.orders.operations.transition` و `subscriptions.operations.transition` را در صورت اعطای آتی خواهد داشت.
- نبود مجوز، کاربر غیرفعال، نقش لغوشده/منقضی یا خطای خواندن RBAC باید به Deny منجر شود.
- عملیات باید با مالکیت/دامنه داده، وضعیت فعلی، idempotency key و Audit بررسی شوند.
- هیچ عملیات مستقیم SQL از پنل/Telegram برای اپراتور مجاز نیست.
- هیچ Role-Permission grant در این مرحله ایجاد نشده است.

## 2. سفارش

### Operator: `paid → provisioning`

Domain Service باید پیش از تغییر وضعیت:
1. مجوز `commerce.orders.operations.transition` و وضعیت فعال کاربر را بررسی کند.
2. مالکیت سفارش و وضعیت فعلی `paid` را بررسی کند.
3. وجود سند `purchase_debit` با وضعیت `posted`، مبلغ دقیق سفارش، ارز صحیح و actor/customer صحیح را تأیید کند.
4. وجود رویداد provisioning یکتا در Outbox را بررسی کند؛ رویداد پرداخت قبلاً در انتقال `pending_payment → paid` توسط Trigger ساخته می‌شود.
5. تغییر وضعیت و هر claim/retry لازم را در D1 batch اتمیک و idempotent انجام دهد.

### فقط سرویس سیستم

- `provisioning → completed`: فقط پس از اثبات فعال بودن اشتراک، Assignment معتبر، Lease/Credential فعال و تحویل موفق نتیجه.
- `provisioning → failed`: فقط پس از شکست قطعی و اتمام retry policy؛ ظرفیت رزروشده باید آزاد شده و failure code امن ثبت شده باشد.
- Operator نمی‌تواند این دو نتیجه را دستی ثبت کند.
- انتقال‌های پرداخت، لغو سفارش، refund_pending و refunded خارج از این مجوز هستند.

## 3. تعلیق اشتراک: `active → suspended`

Domain Service باید مجوز `subscriptions.operations.transition`، مالکیت/دامنه اشتراک، وضعیت `active` و دلیل غیرخالی را بررسی کند.

تمام مراحل زیر باید در **یک D1Database.batch()** و یک تراکنش اتمیک انجام شوند:

1. Assignmentهای `provisioning/active/draining` مربوط به اشتراک را به وضعیت terminal مناسب منتقل کند؛ مسیر معمول تعلیق، `revoked` با `ended_at` است. Trigger موجود ظرفیت رزروشده باقی‌مانده را آزاد و رویدادهای release را ثبت می‌کند.
2. مقدار `subscriptions.reserved_bytes` را به‌اندازه مجموع `remaining_bytes` Leaseهای فعال کاهش دهد؛ سپس تمام `quota_leases` فعال را با `remaining_bytes = 0` به `revoked` تبدیل و `closed_at` ثبت کند.
3. Credentialهای فعال را `revoked` کند و `revoked_at` ثبت کند.
4. یک ردیف `audit_logs` با مقادیر زیر درج کند:
   - `target_type = 'subscription'`
   - `target_id = subscription.id`
   - `action = 'subscriptions.suspend'`
   - `actor_user_id = authenticated user id`
   - `reason = non-empty operator reason`
   - `created_at = subscriptions.updated_at` مورد استفاده در UPDATE
5. در پایان وضعیت اشتراک را `suspended` و `updated_at` را تنظیم کند.

Trigger دیتابیس این موارد را کنترل می‌کند:
- هیچ Assignment زنده، Lease فعال، Credential فعال یا Reservation با وضعیت pending/committed باقی نمانده باشد.
- Audit دارای actor و reason موجود باشد.
- `quota_bytes`, `used_bytes`, `starts_at`, `expires_at`, `activated_at`, `ended_at` تغییر نکرده باشند و `reserved_bytes = 0` باشد.

اگر هر مرحله شکست بخورد، کل batch باید rollback شود؛ اشتراک نباید در حالت نیمه‌تعلیق باقی بماند.

## 4. فعال‌سازی مجدد: `suspended → active`

فعال‌سازی مجدد به معنای بازگرداندن Assignment یا Credential قدیمی نیست. ابتدا مسیر سرویس جدید باید آماده شود.

پیش از UPDATE وضعیت اشتراک، همان D1 batch باید:
1. علت تعلیق را رفع و سلامت Worker جدید/مقصد را بررسی کند.
2. Assignment جدید و ظرفیت متناظر را با جریان استاندارد انتخاب Worker و reservation ایجاد کند.
3. Reservation را commit کند و Assignment را فقط پس از اثبات حسابداری تمام آیتم‌های ظرفیت به `active` برساند.
4. Lease جدید و فعال با `expires_at > now` ایجاد کند.
5. Credential جدید و فعال ایجاد کند؛ Credential revoked قبلی احیا یا دوباره فعال نشود.
6. Audit با `action = 'subscriptions.reactivate'`, `target_type = 'subscription'`, `target_id`, `actor_user_id`, دلیل غیرخالی و `created_at = updated_at` درج کند.
7. در پایان وضعیت اشتراک را `active` کند.

Trigger دیتابیس وجود موارد زیر را بررسی می‌کند:
- Assignment فعال روی Worker با وضعیت `active`.
- Lease فعال و منقضی‌نشده برای همان Assignment.
- Credential فعال برای اشتراک.
- Reservation با وضعیت `committed` و حداقل یک آیتم ظرفیت معتبر؛ تمام آیتم‌های آن Reservation باید با `accounting_mode` متناظر باشند:
  - `measured`: `reserved_remaining_amount > 0` و `committed_remaining_amount = 0`
  - `commitment`: `committed_remaining_amount > 0` و `reserved_remaining_amount = 0`
- اشتراک هنوز منقضی نشده و `used_bytes + reserved_bytes < quota_bytes`.
- سهمیه، مصرف، تاریخ شروع، انقضا، فعال‌سازی اولیه و پایان قبلی تغییر نکرده باشند؛ `reserved_bytes` دقیقاً برابر مجموع `remaining_bytes` Leaseهای فعال جدید باشد.

اگر مسیر سالم جدید یا Audit معتبر وجود نداشته باشد، UPDATE وضعیت رد می‌شود.

## 5. انتقال‌های سیستمی و ممنوع

- `pending_provision → active/failed`: فقط نتیجه Provisioning سیستم.
- `active/suspended → exhausted`: فقط Trigger حسابداری پس از Usage معتبر؛ گزارش دیرهنگام Worker قدیمی پس از تعلیق همچنان ثبت می‌شود و در صورت رسیدن مصرف به سقف، وضعیت به `exhausted` تغییر می‌کند. وضعیت‌های `expired` و `cancelled` با گزارش دیرهنگام بازنویسی نمی‌شوند.
- `active/suspended → expired`: فقط زمان‌بند انقضا.
- هر انتقال به `cancelled`: فقط سرویس لغو با مجوز مستقل `subscriptions.cancel` برای admin و finance، همراه دلیل و Audit.
- تغییر quota، used/reserved bytes، starts_at یا expires_at با Permission انتقال وضعیت مجاز نمی‌شود.
- وضعیت سفارش‌های `completed/failed`، نتیجه سیستم است و اپراتور نمی‌تواند آن را دستی جعل کند.

## 6. وضعیت پیاده‌سازی

- [x] سیاست انتقال‌ها توسط مالک در ۲۰۲۶-۱۲-۰۶ تصویب شد.
- [x] Migration `0004_subscription_transition_guards.sql` گراف وضعیت و پیش‌شرط‌های تعلیق/فعال‌سازی مجدد را enforce می‌کند.
- [x] آزمون‌های SQLite برای انتقال نامعتبر، تعلیق پیش از بستن دسترسی‌ها، Audit اجباری، آزادسازی reserved bytes، حفظ سهمیه و رد فعال‌سازی بدون مسیر سالم اضافه شدند.
- [x] حسابداری Usage اصلاح شد تا گزارش دیرهنگام پس از تعلیق قابل ثبت باشد و فقط اشتراک active/suspended را به exhausted ببرد؛ وضعیت‌های expired/cancelled/failed بازنویسی نمی‌شوند.
- [x] Domain Service تعلیق اشتراک با بررسی RBAC، Audit، idempotency و D1 batch اتمیک پیاده‌سازی شد؛ هیچ Route یا Role grantی فعال نشده است.
- [x] Domain Service انتقال سفارش `paid → provisioning` با بررسی RBAC، خرید posted، رویداد Outbox موجود، Audit، idempotency و D1 batch اتمیک اضافه شد؛ رویداد Outbox دوباره درج نمی‌شود.
- [ ] Domain Service فعال‌سازی مجدد اشتراک؛ باید Assignment/Lease/Credential/Reservation تازه را از مسیر provisioning واقعی بسازد و سپس وضعیت را فعال کند.
- [ ] آزمون موفق end-to-end تعلیق با چند Lease/Assignment و آزادسازی ظرفیت.
- [ ] آزمون موفق انتقال سفارش با خرید posted و Outbox واقعی در CI؛ در حال اجرا.
- [ ] آزمون موفق end-to-end فعال‌سازی مجدد با reservation واقعی measured و commitment.
- [x] آزمون idempotency تعلیق و رد استفاده مجدد از همان کلید با دلیل متفاوت.
- [ ] آزمون retry پس از timeout مبهم و درخواست‌های هم‌زمان.
- [ ] RBAC grantها؛ تا تصویب کامل ماتریس و آزمون‌های مجوز، هیچ grantی ایجاد نشود.

## 7. مرز استقرار

این Migration و قرارداد فقط در Git و محیط‌های تست محلی اجرا می‌شوند. هیچ Production D1، Worker، Secret، Telegram webhook، Cron یا Deploy در این مرحله ایجاد/فعال نشده است. منابع قدیمی حساب Cloudflare خارج از محدوده‌اند و نباید خوانده یا تغییر داده شوند.
