# قرارداد سرویس صدور Credential برای VLESS

تاریخ: 2026-12-09  
شاخه: `develop`

## دامنه این مرحله

`issueVlessCredential` یک سرویس داخلی Control Plane است. این سرویس فقط برای یک Subscription فعال و یک Worker Assignment فعال Credential قابل‌بازیابی صادر می‌کند. در این مرحله هیچ Route عمومی، Telegram Handler، Data Plane Entry یا Cloudflare Secret به آن متصل نشده است.

## ورودی

- `subscriptionId`
- `assignmentId`
- `workerId`
- `vlessUserId`
- `configText`
- `idempotencyKey`
- `requestedAt` بر حسب UTC Unix milliseconds

ورودی باید شناسه UUID معتبر داشته باشد و کلید Idempotency بین ۸ تا ۱۲۸ کاراکتر باشد. نوع Credential در این سرویس ثابت و برابر `vless` است.

## کنترل پیش از صدور

سرویس از D1 وضعیت جاری را می‌خواند و همه موارد زیر را الزام می‌کند:

- Subscription فعال، متعلق به کاربر فعال، در بازه زمانی معتبر؛
- Assignment دقیقاً متعلق به همان Subscription و Worker و دارای وضعیت active؛
- Worker فعال و Cloudflare Account فعال؛
- `service_url` معتبر با HTTPS؛
- کانفیگ از نوع `vless://`، شناسه داخل URL برابر UUID ورودی، میزبان برابر میزبان `service_url`، پورت پیش‌فرض یا 443، و دارای `security=tls` و `type=ws`؛
- هنگام بازیابی نیز همین اتصال دوباره بررسی می‌شود؛ اگر `service_url` Worker بعداً تغییر کند، کانفیگ قدیمی رد می‌شود و به مشتری ارسال نخواهد شد؛
- اندازه کانفیگ حداکثر ۱۶ KiB.

این بررسی اولیه برای پیام خطای روشن است؛ کنترل نهایی وضعیت Subscription، Assignment، Worker و Account در Trigger دیتابیس نیز هنگام INSERT دوباره انجام می‌شود.

## Idempotency و Fingerprint

- کلید Idempotency روی رکورد Credential ذخیره و در سطح دیتابیس یکتا است.
- اثر درخواست با HMAC-SHA256 و Domain Separation مستقل از Lookup Hash محاسبه می‌شود.
- Fingerprint شامل Subscription، Assignment، Worker، نوع Credential، UUID نرمال‌شده و متن دقیق کانفیگ است؛ زمان درخواست در آن نیست تا Retry معتبر با زمان جدید همان عملیات تلقی شود.
- نسخه کلید HMAC همراه Fingerprint ذخیره می‌شود تا پس از Rotation نیز Retry قدیمی قابل بررسی باشد.
- همان Idempotency Key با Fingerprint متفاوت رد می‌شود.
- Retry دقیق همان درخواست، شناسه Credential قبلی را برمی‌گرداند و Credential جدید نمی‌سازد.
- اگر کلید نسخه قدیمی از Keyring خارج شده باشد، سرویس به‌جای حدس یا صدور مجدد، درخواست را fail-closed رد می‌کند.

## رفتار صدور مجدد و Failover

- اگر Credential فعال برای همان Assignment وجود داشته باشد و Fingerprint درخواست یکسان باشد، نتیجه `already_active` است؛ هیچ Rotation انجام نمی‌شود.
- اگر برای همان Assignment محتوای متفاوتی درخواست شود، عملیات رد می‌شود. تغییر عادی کانفیگ نباید ناخواسته Credential را بچرخاند.
- اگر Credential فعال قبلی به Assignment دیگری متصل باشد و Assignment جدید معتبر باشد، Credential قبلی به `rotated` تغییر وضعیت می‌دهد و Credential جدید با نسخه بالاتر درج می‌شود.
- شناسه Credential قبلی در `rotated_from_credential_id` نگهداری می‌شود.
- درج Credential جدید، ثبت Lookup Hash و Rotation قبلی در یک D1 Batch انجام می‌شود. خطای هر مرحله باید کل Batch را Rollback کند.
- Unique Index روی Credential فعال Subscription، Idempotency Key و (Subscription, Credential Version) از صدور هم‌زمان تکراری جلوگیری می‌کند.
- Lookup Hash قدیمی حذف نمی‌شود؛ اما Resolver به‌دلیل وضعیت `rotated` دیگر آن Credential را تحویل نمی‌دهد.

## ذخیره‌سازی و خروجی

- UUID خام و متن کانفیگ فقط در پاکت AES-256-GCM ذخیره می‌شوند.
- Lookup Hash و Fingerprint با HMAC و نسخه کلید ذخیره می‌شوند.
- هیچ Secret یا متن کانفیگی در D1 به‌صورت خام، Log یا Outbox قرار نمی‌گیرد.
- خروجی سرویس فقط شناسه Credential، Subscription، Assignment، Worker، نسخه Credential و شناسه Credential قبلی را برمی‌گرداند؛ متن کانفیگ برگردانده نمی‌شود.
- بازیابی متن کانفیگ برای مشتری فقط از مسیر Resolver مالکیت‌محور و در زمان تحویل انجام می‌شود.

## خطاهای Fail-Closed

درخواست در صورت نامعتبر بودن ورودی، کانفیگ ناسازگار با Worker، کلید ناموجود، Subscription/Assignment غیرفعال، تعارض Idempotency، تعارض Credential فعال یا خطای هم‌زمانی رد می‌شود. سرویس در این حالت Credential ناقص یا Lookup Hash یتیم باقی نمی‌گذارد.

## تست‌های موردنیاز

- صدور اولیه و رمزگشایی موفق؛
- Retry دقیق و Retry با محتوای متفاوت؛
- درخواست جدید یکسان برای همان Assignment بدون Rotation؛
- تغییر کانفیگ در همان Assignment؛
- Failover و Rotation اتمیک؛
- میزبان اشتباه، UUID اشتباه، Subscription منقضی؛
- دو درخواست هم‌زمان با یک Idempotency Key؛
- خطای Batch و Rollback؛
- کلید HMAC قدیمی و وضعیت verify_only.

## محدودیت اجرایی

این مرحله کد سرویس، Migration 0012 و تست‌های محیط Worker/SQLite را اضافه می‌کند. هنوز:
- فراخوانی از Worker Failover یا Order Provisioning پیاده نشده؛
- Telegram Handler برای ارسال کانفیگ وجود ندارد؛
- کلیدهای واقعی در Cloudflare Secrets Provision نشده‌اند؛
- مسیر VLESS به Resolver و Admission متصل نیست؛
- اعتبارسنجی روی Production D1 یا Edge واقعی انجام نشده است.

Deploy Guard باید فعال بماند و هیچ استقراری از این تغییر انجام نمی‌شود.


## الزام Endpoint Metadata — Migration 0013

صدور VLESS اکنون به `workers.vless_endpoint_metadata_json` نسخه ۱ وابسته است. سرویس فقط وقتی درخواست را می‌پذیرد که URI ورودی با HTTPS origin، WebSocket path و queryهای صریح metadata تطبیق کامل داشته باشد. queryهای تکراری یا ناشناخته و SNI/Host تعریف‌نشده رد می‌شوند.

در حال حاضر `configText` هنوز ورودی داخلی سرویس است؛ Builder واقعی که آن را از UUID و metadata معتبر بسازد، هنوز پیاده نشده است. همچنین Provider واقعی که metadata را از route نصب‌شده استخراج و ثبت کند وجود ندارد. بنابراین مقدار JSON در D1 به‌تنهایی مدرک نصب route یا اعتماد به نویسنده نیست. تا زمان تکمیل Provisioning معتبر، Worker فاقد metadata نمی‌تواند VLESS جدید صادر کند.

Migration 0013 این ستون را nullable نگه می‌دارد و هیچ داده قدیمی را با حدس پر نمی‌کند. این تصمیم عمداً می‌تواند صدور یا بازیابی Credentialهای Workerهای قدیمی را تا زمان تطبیق و ثبت metadata معتبر متوقف کند.
