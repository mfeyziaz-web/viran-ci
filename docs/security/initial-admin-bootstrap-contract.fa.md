# قرارداد راه‌اندازی مدیر اولیه VIRAN

**وضعیت:** Migration ۰۰۰۶، handler وبهوک و سرویس bootstrap در شاخه develop پیاده‌سازی شده‌اند. CI نهایی commit `b999f52` موفق است: Typecheck و ۵۷ آزمون در ۱۳ فایل پاس شدند. هیچ webhook واقعی یا مدیر Production ایجاد نشده است.  
**هدف:** ایجاد اولین مدیر فقط از هویت Telegram مالک تأییدشده، بدون مسیر ثبت‌نام عمومی یا اعطای خودکار مجوز.

## وضعیت فعلی Schema

- جدول‌های `users`, `user_identities`, `roles`, `permissions`, `role_permissions`, `user_roles` در Migration اولیه وجود دارند.
- مجوز `worker.failover.notify` seed شده است.
- هیچ Role یا Role grant به‌صورت پیش‌فرض برای این مجوز ایجاد نمی‌شود.
- آزمون Runtime بررسی می‌کند که permission به هیچ نقشی به‌صورت خودکار اعطا نشده باشد؛ این آزمون در CI شماره ۶۶ موفق شد.
- در حال حاضر هیچ مدیر Production ساخته نشده و هیچ Telegram Bot token یا شناسه مالک در مخزن قرار ندارد.

## ماتریس دسترسی

ماتریس نقش‌ها و مجوزها در [ماتریس دسترسی RBAC](./rbac-permission-matrix.draft.fa.md) در ۲۰۲۶-۱۲-۰۶ تأیید و در Migration 0005 پیاده‌سازی شده است. نقش admin grantهای مصوب خود را دریافت می‌کند و هیچ مجوز finance.* ندارد؛ دسترسی مالی نیازمند انتساب جداگانه نقش finance است. گیت قدیمیِ انتظار برای تأیید ماتریس برطرف شده، اما گیت‌های امنیتی bootstrap همچنان برقرارند.

## اصل امنیتی

وجود اولین مدیر نباید به معنی بازبودن ثبت‌نام مدیر باشد. مسیر bootstrap باید محدود، یک‌بارمصرف، قابل ممیزی و مستقل از endpoint عمومی باشد.

## جریان پیشنهادی

1. مالک، شناسه عددی Telegram خود را از مسیر امن به‌عنوان Secret با نام `VIRAN_BOOTSTRAP_ADMIN_TELEGRAM_ID` روی Worker عملیاتی تازه ثبت می‌کند.
2. توکن ربات فقط در Secret با نام TELEGRAM_BOT_TOKEN نگهداری می‌شود.
3. Secret مستقل webhook با نام TELEGRAM_WEBHOOK_SECRET تعریف می‌شود. Worker فقط درخواست POST به مسیر ثابت webhook را می‌پذیرد که هدر X-Telegram-Bot-Api-Secret-Token آن با این Secret مطابقت داشته باشد. Secret وبهوک و Bot token دو مقدار مجزا هستند.
4. شناسه فرستنده از payload معتبر Telegram استخراج می‌شود؛ شناسه ارسالی از متن پیام یا پارامتر URL قابل اعتماد نیست.
5. درخواست bootstrap فقط وقتی مجاز است که شناسه فرستنده دقیقاً با `VIRAN_BOOTSTRAP_ADMIN_TELEGRAM_ID` برابر باشد.
6. عملیات فقط وقتی اجرا می‌شود که هیچ کاربر دارای نقش مدیریتی فعال از قبل وجود نداشته باشد.
7. ایجاد کاربر، هویت Telegram، نقش سیستمی، انتساب نقش، مجوزها و audit event باید در یک `D1Database.batch()` اتمیک انجام شود.
8. قیدهای یکتا و guardهای دیتابیس باید جلوی دو bootstrap هم‌زمان را بگیرند؛ صرفاً بررسی قبلی با SELECT کافی نیست.
9. پس از موفقیت، bootstrap قفل می‌شود و Secret bootstrap باید حذف یا غیرفعال شود.
10. هر تلاش ناموفق یا تکراری، در صورت امکان و بدون ثبت شناسه خام تلگرام، توکن، secret یا متن پیام، با نتیجه‌ای امن ثبت ممیزی شود.


## بازبینی فنی بر اساس Schema و RBAC مصوب

### یافته‌های قطعی از مخزن
- جدول‌های users و user_identities در Migration 0001 وجود دارند. وضعیت users.status برای مدیر اولیه باید active باشد؛ هویت با provider=telegram و provider_user_id برابر شناسه عددی فرستنده ثبت می‌شود. قید UNIQUE(provider, provider_user_id) از اتصال یک حساب Telegram به چند کاربر جلوگیری می‌کند.
- جدول user_roles ستون assigned_by را nullable تعریف کرده است؛ در bootstrap اولیه چون هنوز مدیر دیگری وجود ندارد، مقدار آن NULL می‌ماند و ممیزی جداگانه با actor سیستمی/بدون actor انسانی ثبت می‌شود. نباید مدیر اولیه به‌اشتباه عامل انتساب نقش خودش معرفی شود.
- جدول audit_logs موجود و append-only است. actor_user_id می‌تواند NULL باشد؛ رویداد bootstrap باید action، target_type، target_id، reason و metadata حداقلی داشته باشد و شناسه عددی Telegram یا Secretها را در metadata ذخیره نکند.
- Migration 0005 تعداد ۳۱ مجوز و ۵۲ role grant مصوب را seed می‌کند. bootstrap فقط role admin را به کاربر مالک متصل می‌کند؛ هیچ grant تازه‌ای نباید در زمان bootstrap ساخته شود و role finance نیز خودکار اعطا نمی‌شود.
- مسیر `POST /telegram/webhook` در `src/index.ts` به handler مستقل `src/telegram/webhook.ts` متصل شده است؛ این مسیر فقط با Secret وبهوک معتبر، JSON محدود و فرمان خصوصی `/bootstrap` وارد سرویس می‌شود.

### قرارداد درخواست و اعتبارسنجی
- مسیر پیشنهادی ثابت: POST /telegram/webhook؛ هیچ Bot token، Telegram ID یا secret در URL قرار نگیرد.
- فقط درخواست دارای TELEGRAM_WEBHOOK_SECRET معتبر، بدنه JSON معتبر و اندازه محدود پذیرفته شود. نبود Secret یا مقدار هدر، رد درخواست است.
- برای bootstrap فقط پیام خصوصی مستقیم از کاربر مجاز است؛ پیام گروه، کانال، پیام فرستنده ربات، callback/queryهای خارج از قرارداد و payload ناقص رد شوند.
- هویت فقط از `message.from.id` با نوع عدد صحیح امن و مثبت استخراج می‌شود. username، first_name، last_name و متن پیام جایگزین شناسه هویت نیستند؛ `chat.id` فقط برای اطمینان از private chat بودن و ارسال پاسخ استفاده می‌شود و باید با شناسه فرستنده برابر باشد.
- فرمان bootstrap ثابت و دقیقاً `/bootstrap` است. شناسه فرستنده پس از اعتبارسنجی نوع/فرمت، به‌صورت رشته canonical با `VIRAN_BOOTSTRAP_ADMIN_TELEGRAM_ID` مقایسه می‌شود؛ شناسه از username یا متن استخراج نمی‌شود.
- `update_id` در این مرحله برای احراز هویت یا تصمیم bootstrap استفاده نمی‌شود؛ idempotency عملیات با قفل singleton در D1 تضمین می‌شود. شناسه Update هرگز عامل اثبات مالکیت نیست.
- پاسخ به درخواست نامعتبر عمومی و کم‌جزئیات باشد تا وجود/عدم وجود شناسه مالک افشا نشود. هیچ داده حساس یا متن کامل Update در log ثبت نشود.

### قفل یک‌بارمصرف و اتمیک بودن
- Migration مستقل `0006_admin_bootstrap_state.sql` جدول singleton با CHECK (id = 1)، claim_token، claimed_at، completed_at و completed_user_id را ایجاد و ردیف اولیه pending را seed می‌کند. این جدول شناسه مالک یا Secret ندارد و Triggerهای آن انتقال‌های غیرمجاز و حذف singleton را رد می‌کنند.
- سرویس `src/services/admin-bootstrap.ts` کل عملیات را در یک `D1Database.batch()` انجام می‌دهد. دستور اول قفل را با claim token تصادفی و شرط نبود مدیر فعال می‌گیرد؛ سپس user، Telegram identity، انتساب admin و audit ایجاد و در دستور آخر قفل completed می‌شود. هر INSERT وابسته در صورت نبود پیش‌نیاز عمداً مقدار NULL را به کلید اصلی NOT NULL می‌دهد تا SQL خطا کند و کل batch rollback شود؛ بنابراین claim ناموفق یا پیش‌نیاز ناقص نمی‌تواند رکورد نیمه‌کاره باقی بگذارد.
- claim، ایجاد رکوردها، ثبت audit و نهایی‌سازی قفل در همان batch هستند. هر خطای SQL/FK/UNIQUE کل batch را rollback می‌کند. سرویس علاوه بر این، `meta.changes` هر شش دستور را بررسی می‌کند و فقط وقتی هر شش مقدار دقیقاً ۱ باشند موفقیت را اعلام می‌کند. بررسی قبلی با SELECT به‌تنهایی قفل هم‌زمانی محسوب نمی‌شود.
- رکورد user_roles باید به role-admin-v1 اشاره کند، assigned_by=NULL داشته باشد و بدون expires_at و revoked_at ایجاد شود. وضعیت کاربر active است.
- شرط «مدیر موجود» باید بر اساس انتساب role admin که revoked_at IS NULL و expires_at IS NULL OR expires_at > now است ارزیابی شود؛ صرف وجود ردیف user یا identity ملاک نیست.
- پس از موفقیت، bootstrap برای همیشه بسته می‌ماند؛ حذف Secret راهکار دفاعی تکمیلی است، نه تنها قفل. اجرای مجدد نباید مدیر دوم، identity دوم یا audit گمراه‌کننده بسازد.

### آزمون‌های اجباری
1. هدر غایب/غلط، Secret پیکربندی‌نشده، JSON خراب، بدنه بیش از حد و method/path اشتباه.
2. پیام گروهی، فرستنده ربات، شناسه غیرعددی/غیرصحیح، فرمان اشتباه و درخواست غیرمالک.
3. مالک مجاز با username خالی یا تغییرکرده همچنان بر اساس ID عددی شناسایی شود.
4. شناسه Telegram تکراری از قبل به کاربر دیگری متصل باشد؛ کل عملیات بدون رکورد ناقص rollback شود.
5. اجرای مجدد پس از موفقیت هیچ تغییر جدیدی ایجاد نکند.
6. دو درخواست هم‌زمان؛ دقیقاً یکی موفق شود و دیگری بدون ساخت user/identity/role/audit اضافی رد شود.
7. خطا در هر مرحله از batch؛ هیچ user، identity، role assignment، audit completion یا قفل نیمه‌کاره باقی نماند.
8. مدیر اولیه هیچ نقش finance و هیچ grant اضافه‌ای دریافت نکند.
9. هیچ تستی از شبکه Telegram یا Cloudflare Production استفاده نکند؛ fetch و D1 باید محلی/ساختگی باشند.

### گیت‌های باقی‌مانده
- [x] قرارداد فنی bootstrap و مرزهای Production تصویب شد.
- [x] Migration 0006 برای singleton bootstrap state و guardهای تغییر وضعیت اضافه شد؛ CI شماره ۱۰۷ موفق شد.
- [x] parser/validator وبهوک و سرویس bootstrap پیاده‌سازی شدند؛ آزمون‌های وبهوک، درخواست غیرمالک، پیام گروهی/ربات، فرمان نامعتبر، اجرای مجدد و دو درخواست هم‌زمان اضافه شدند.
- [x] D1 batch سرویس تمام شش تغییر را کنترل می‌کند؛ شکست UNIQUE/FK/SQL باعث rollback کامل می‌شود.
- [x] CI شماره ۱۰۷: Typecheck موفق و ۵۰ آزمون Runtime در ۱۲ فایل موفق بود.
- [x] CI شماره ۱۱۷ (commit `a6442f5`): Typecheck موفق و ۵۶ آزمون Runtime در ۱۳ فایل موفق بود.
- [x] CI شماره ۱۱۹ (commit `b999f52`): Typecheck موفق و ۵۷ آزمون Runtime در ۱۳ فایل موفق؛ شامل rollback هویت تکراری، سخت‌سازی قالب Secret و concurrency handler.
- [ ] ثبت سه Secret فقط روی Worker مستقل Production تازه، پس از تأیید و ایجاد منابع: TELEGRAM_BOT_TOKEN، TELEGRAM_WEBHOOK_SECRET، VIRAN_BOOTSTRAP_ADMIN_TELEGRAM_ID.
- [ ] ثبت webhook واقعی و حذف/غیرفعال‌سازی Secret bootstrap فقط پس از اجازه صریح و آزمون محیط مستقل.

## گیت‌های عملیاتی باقی‌مانده

- [ ] تعیین قطعی شناسه Telegram مالک و ثبت آن فقط به‌صورت Secret؛ در Git یا پیام‌های عمومی قرار نگیرد.
- [ ] تعریف Secret مستقل TELEGRAM_WEBHOOK_SECRET در کنار TELEGRAM_BOT_TOKEN؛ این دو Secret قابل جایگزینی با یکدیگر نیستند.
- [x] تکمیل و تأیید ماتریس Permissionها و Role grantها در Migration 0005؛ ۳۱ Permission و ۵۲ grant ثبت شده‌اند.
- [x] تأیید مجموعه مجوزهای نقش admin؛ مدیر grantهای مصوب خود را دریافت می‌کند و هیچ مجوز مالی ندارد.
- [x] جدول singleton و قفل اتمیک bootstrap در Migration مستقل 0006.
- [x] اعتبارسنجی هدر محرمانه Telegram webhook و محدودیت بدنه درخواست.
- [x] آزمون درخواست غیرمالک، webhook نامعتبر، اجرای دوباره و دو درخواست هم‌زمان.
- [x] ثبت audit event حداقلی و عدم ثبت شناسه خام تلگرام یا Secret در metadata/log.
- [x] آزمون rollback هویت تکراری و بازبینی CI محلی تکمیل شد؛ CI شماره ۱۱۹ سبز است.
- [ ] بازبینی نهایی امنیتی و تأیید جداگانه محیط مستقل پیش از هر Deploy.

## ممنوعیت‌ها

- endpoint عمومی برای ساخت مدیر بدون اثبات هویت Telegram مالک.
- اعتماد به username یا نام نمایشی به‌جای شناسه عددی Telegram.
- قرار دادن Telegram ID، bot token یا webhook secret در سورس کد.
- اعطای خودکار مجوزها به همه کاربران یا همه نقش‌ها.
- استفاده از شناسه حساب، Worker، D1 یا تنظیمات قدیمی Cloudflare.
- فعال‌کردن webhook واقعی یا ارسال پیام واقعی پیش از تأیید مالک و آزمون محیط مستقل.

## مرز فعلی

این سند هیچ Secret واقعی، کاربر Production، webhook واقعی، Worker یا دیتابیس Production ایجاد نمی‌کند. ماتریس Permissionها در Migration 0005 و قفل یک‌بارمصرف در Migration 0006 ثبت شده‌اند؛ handler و سرویس bootstrap در کد پیاده‌سازی شده‌اند، اما تا تأیید جداگانه محیط مستقل، هیچ webhook واقعی یا مدیر Production فعال نمی‌شود.
