# ممیزی شکاف‌های پذیرش درخواست VLESS/TCP

تاریخ: 2026-12-09  
شاخه بررسی‌شده: `develop`  
HEAD بررسی‌شده: `dcf34b0f4ad1c1992197d7e99cf5f15a9b123f25`

## هدف

تعیین اینکه آیا اجزای فعلی VLESS، WebSocket و TCP می‌توانند با ایمنی در یک مسیر درخواست واحد ترکیب شوند یا خیر؛ بدون فعال‌کردن Route عمومی، تغییر منابع Cloudflare یا استقرار.

## وضعیت تست

اجرای CI شماره `48328740822` روی همین HEAD موفق است:
- 25 فایل تست و 452 تست موفق
- Typecheck موفق
- تولید Cloudflare Runtime Types موفق
- Deploy Guard با موفقیت استقرار را مسدود کرده است

این نتیجه صحت تست‌های خودکار را نشان می‌دهد، نه دسترسی واقعی Edge به مقصدهای TCP یا عملکرد پراکسی در شبکه واقعی.

## اجزای موجود

1. `websocket-upgrade.ts`: فقط پذیرش GET با Upgrade وب‌سوکت؛ به Worker entry متصل نیست.
2. `vless.ts`: تجزیه Header اولیه VLESS برای TCP؛ UDP و Addons پشتیبانی نمی‌شوند.
3. `vless-tcp-preflight.ts`: UUID درخواست را با `expectedUserId` از قبل معتبرشده مقایسه می‌کند و Destination Policy را اعمال می‌کند.
4. `tcp-socket-opener.ts` و `cloudflare-tcp-socket.ts`: اتصال TCP فقط برای IPهایی که Policy اجازه می‌دهد؛ Hostname فعلاً رد می‌شود.
5. `websocket-tcp-bridge.ts`: اتصال دوطرفه WebSocket/TCP با محدودیت صف و بافر؛ به هیچ Route متصل نیست.

این اجزا هنوز یک جریان پذیرش درخواست end-to-end نیستند.

## شکاف‌های مسدودکننده

### 1. منبع معتبر برای UUID مشتری وجود ندارد

در Migration 0001 جدول `subscription_credentials` شامل `credential_hash` یا `credential_ciphertext` به‌همراه `credential_key_version` است. اما در کد فعلی:
- Resolver برای پیدا کردن Credential از روی UUID دریافتی وجود ندارد.
- سرویس رمزگشایی Credential و مدیریت نسخه کلید در مسیر VLESS مشاهده نشد.
- `preflightVlessTcpRequest` فقط UUID مورد انتظار را از فراخواننده می‌گیرد؛ خودش هویت مشتری را از D1 اثبات نمی‌کند.

اگر فقط Hash ذخیره شود، مقایسه Header خام VLESS با آن به یک قرارداد مشخص برای Hash/lookup نیاز دارد. اگر Ciphertext ذخیره شود، رمزگشایی به Key Management و کنترل دسترسی نیاز دارد. نباید یکی از این دو روش را بدون تصمیم امنیتی فرض کرد.

### 2. دروازه مجوز Subscription و Assignment وجود ندارد

قبل از بازکردن Socket باید وضعیت واقعی این موارد به‌صورت اتمیک یا با قرارداد سازگار بررسی شود:
- Credential فعال و متعلق به Subscription موردنظر
- وضعیت User و Subscription و بازه زمانی اعتبار
- Assignment فعال و Worker/Account مجاز
- سهمیه قابل استفاده و Reservation/Lease معتبر
- وضعیت تعلیق، لغو یا Failover هم‌زمان

در حال حاضر preflight فقط UUID و مقصد را بررسی می‌کند؛ هیچ‌یک از این مجوزهای تجاری/عملیاتی را بررسی نمی‌کند.

### 3. صدور Stream Lease در Migration 0009 مسدود است

Trigger با نام `trg_quota_lease_v2_mode_guard` هر Lease جدیدی را که `reporting_mode` آن `quota_do_final` نباشد رد می‌کند. بنابراین درج Lease با `data_plane_stream` در وضعیت فعلی مجاز نیست.

این موضوع با وجود endpoint دریافت Usage Report حل نمی‌شود؛ وجود ingestion endpoint به معنی وجود مسیر صدور Lease و رزرو معتبر برای Stream نیست.

### 4. هویت و کلید امضای Data Plane هنوز متصل نیست

در مسیر فعلی Usage Report از Secret سراسری HMAC استفاده می‌شود و `sourceInstanceId` در Payload به‌تنهایی اثبات هویت مستقل یک Worker نیست. Registry کلید عمومی، صدور Source Instance، Provisioning امن کلید خصوصی و اتصال Key Version به Lease هنوز پیاده‌سازی نشده‌اند.

پیشنهاد Ed25519 در ممیزی قبلی ثبت شده، اما هنوز تصمیم اجرایی نهایی یا آزمون Provisioning ندارد.

### 5. تولید Usage از خود TCP Bridge وجود ندارد

Bridge فقط بایت‌ها را منتقل می‌کند. Producer برای شمارش Upload/Download، تعیین مرز مشاهده، ساخت Batchهای پایدار، شماره‌گذاری Sequence، ثبت Epoch و بازیابی پس از Restart وجود ندارد. بدون آن، ادعای کنترل حجم و تسویه واقعی مصرف درست نیست.

## ترتیب پیشنهادی قبل از اتصال به Worker Entry

1. تثبیت قرارداد Credential: نوع، قالب UUID، Hash یا Encryption، نسخه کلید، Rotation و Revoke.
2. ساخت Resolver امن Credential و سرویس Admission که User، Subscription، Assignment، Worker و وضعیت زمانی را بررسی کند.
3. طراحی و تست صدور Stream Lease؛ اصلاح محافظ Migration فقط پس از تکمیل قرارداد Stream و تست زنجیره Migration.
4. تعیین Source Instance پایدار و Registry کلیدها؛ آزمون امضای Ed25519 و Provisioning در Worker Runtime.
5. طراحی Producer مصرف TCP شامل Upload/Download، Sequence، Epoch، دوام، Retry و Watermark.
6. سپس ساخت Request Handler ایزوله که Admission، VLESS preflight، Destination Policy، TCP opener و Bridge را به‌ترتیب اجرا کند.
7. پس از تست کامل Handler و بررسی امنیتی، تصمیم جداگانه برای اتصال Route به `src/index.ts)؛ این مرحله به‌خودی‌خود مجوز Deploy نیست.

## قواعدی که نباید دور زده شوند

- هیچ Route عمومی VLESS تا تکمیل مراحل بالا فعال نشود.
- هیچ اتصال TCP قبل از احراز Credential، مجوز Subscription/Assignment و Destination Policy ایجاد نشود.
- نبودن یا نامشخص‌بودن وضعیت سهمیه، کلید، Lease یا هویت Source باید Fail Closed باشد.
- شکست یا بسته‌شدن Bridge نباید به‌عنوان بایت تحویل‌شده/مصرف‌شده گزارش شود.
- انقضا یا لغو Subscription به‌تنهایی مجوز آزادکردن Reservation بدون تسویه معتبر نیست.
- هیچ Secret، Binding، Worker، D1 یا منبع Cloudflare در این مرحله ساخته یا تغییر داده نشود.

## نتیجه

**هنوز برای ساخت یک Handler قابل اتکا و اتصال آن به Worker Entry آماده نیستیم.** اجزای شبکه‌ای اولیه موجودند، اما زنجیره اعتماد از UUID ورودی تا Credential معتبر، مجوز Subscription، Stream Lease و گزارش مصرف واقعی کامل نیست.

قدم فنی بعدی باید قرارداد و Resolver امن Credential به‌همراه Admission Subscription/Assignment باشد؛ نه فعال‌کردن WebSocket Route یا بازکردن Socket از ورودی عمومی.


## تصمیم محصول: بازیابی کانفیگ مشتری

تصمیم تأییدشده:
- ربات فقط در زمانی که Subscription واقعاً فعال و معتبر است باید بتواند همان کانفیگ صادرشده را دوباره به مشتری تحویل دهد.
- برای Subscription منقضی‌شده، ارسال مجدد کانفیگ ممنوع است؛ مشتری باید اشتراک جدید تهیه کند.
- برای Subscription تعلیق‌شده یا لغوشده نیز ارسال ممنوع است، مگر اینکه وضعیت آن از مسیر مجاز دوباره به حالت فعال برگردد.
- تمدید زمان یا افزایش حجمِ اشتراک فعال نباید بی‌دلیل Credential را عوض کند؛ ارسال مجدد باید همان Credential فعال و همان نسخه را بازگرداند.

### پیامد ذخیره‌سازی

Migration 0001 در `subscription_credentials` دو حالت انحصاری دارد:
- `credential_hash` بدون Ciphertext و بدون نسخه کلید؛
- `credential_ciphertext` همراه با `credential_key_version` و بدون Hash.

برای امکان ارسال مجدد همان کانفیگ فعال، Hash به‌تنهایی کافی نیست. مسیر انتخابی برای Credentialهای قابل‌بازیابی، نگهداری Ciphertext رمزگذاری‌شده با نسخه کلید مشخص است. رمزگشایی فقط در سرویس مجاز تحویل کانفیگ انجام می‌شود؛ مقدار خام Credential نباید در Log، Outbox، گزارش مدیریتی یا پیام‌های غیرمشتری ذخیره شود.

### کنترل تحویل

هر درخواست ارسال مجدد باید در همان لحظه تحویل، وضعیت Subscription و Credential را از منبع معتبر بررسی کند؛ اعتبارسنجی زمان صدور یا Cache قدیمی کافی نیست. شرط ارسال:
- Subscription متعلق به همان مشتری و در وضعیت فعال باشد؛
- زمان انقضا نرسیده باشد؛
- Credential متعلق به همان Subscription و در وضعیت active باشد؛
- Assignment/Worker و وضعیت سرویس مطابق سیاست عملیاتی مجاز باشند.

در صورت انقضا، حتی اگر پاک‌سازی داده هنوز اجرا نشده باشد، API باید ارسال را رد کند. پاک‌سازی Ciphertext و لغو Credential منقضی‌شده باید یک فرایند مستقل و قابل‌بازیابی با ثبت نتیجه باشد؛ جزئیات زمان‌بندی و نگهداری Hash برای ممیزی پیش از Migration یا کدنویسی جداگانه بررسی می‌شود. تعلیق موقت به‌تنهایی نباید باعث حذف Ciphertext شود، چون ممکن است اشتراک از مسیر مجاز دوباره فعال شود.

این تصمیم فقط قرارداد محصول و ذخیره‌سازی را مشخص می‌کند؛ هنوز هیچ Migration، Resolver، رمزنگاری، کلید یا مسیر ارسال کانفیگی پیاده‌سازی نشده است.
