# قرارداد اجرایی Challenge چرخه عمر کلید Data Plane

**وضعیت:** قرارداد Runtime محلی برای PR25؛ هیچ endpoint عمومی یا Provisioning واقعی Cloudflare در این مرحله فعال نمی‌شود.

## دامنه

سرویس `src/services/data-plane-source-lifecycle.ts` عملیات زیر را در D1 اجرا می‌کند:

- ایجاد اتمیک Source در حالت `provisioning`، کلید `pending`، Challenge و رویدادهای اولیه.
- ایجاد کلید `pending` و Challenge چرخش برای Source فعال.
- در هر Source حداکثر یک کلید `pending` مجاز است؛ تا تعیین تکلیف کلید قبلی، چرخش بعدی پذیرفته نمی‌شود.
- تأیید possession کلید با Ed25519 و فعال‌سازی/چرخش اتمیک.
- ابطال Source و تمام کلیدهای وابسته در یک D1 batch.

هیچ Private Key در این سرویس دریافت یا ذخیره نمی‌شود. سرویس فقط کلید عمومی ۳۲ بایتی، nonce و امضای Challenge را پردازش می‌کند. نگهداری و Provisioning Secret واقعی هنوز پیاده‌سازی نشده است.

## بایت‌های دقیق امضاشونده

نسخه قرارداد ثابت: `1`.

پیام امضاشونده دقیقاً به این صورت ساخته می‌شود:

```text
UTF8("VIRAN-DP-KEY-CHALLENGE-V1\\0")
||
UTF8(JSON.stringify([
  1,
  purpose,
  sourceInstanceId,
  keyId,
  keyVersion,
  expiresAt,
  nonce
]))
```

ترتیب عناصر آرایه ثابت است و هیچ property اختیاری یا ورودی آزاد JSON پذیرفته نمی‌شود.

- `purpose`: فقط `enrollment` یا `rotation`.
- `sourceInstanceId` و `keyId`: شناسه‌های دقیق ثبت‌شده در D1.
- `keyVersion`: نسخه افزایشی کلید.
- `expiresAt`: زمان انقضای ثبت‌شده Challenge بر حسب Unix milliseconds.
- `nonce`: ۳۲ بایت تصادفی به شکل Base64URL بدون padding؛ فقط hash آن در D1 ذخیره می‌شود.
- امضا: Ed25519، دقیقاً ۶۴ بایت، Base64URL بدون padding.

مقایسه nonce با `SHA-256(decodedNonce)` انجام می‌شود. Verify فقط با کلید عمومی ثبت‌شده همان Key انجام می‌شود. Challenge منقضی، مصرف‌شده، متعلق به Source/Key دیگر یا با purpose نامنطبق رد می‌شود.

## ترتیب اتمیک Enrollment

1. درج Source با وضعیت `provisioning`.
2. درج Key با وضعیت `pending`.
3. درج Challenge با نتیجه `pending`.
4. ثبت رخدادهای `source_created` و `key_registered`.
5. پس از Verify موفق: Challenge به `verified`، Key به `active` و Source به `active` می‌رود؛ رخدادهای متناظر در همان D1 batch ثبت می‌شوند.

اگر هر مرحله از batch نهایی شکست بخورد، هیچ transition ناقصی نباید commit شود.

## ترتیب اتمیک Rotation

1. کلید جدید با نسخه بزرگ‌تر و وضعیت `pending` ثبت می‌شود.
2. Challenge با purpose برابر `rotation` صادر می‌شود.
3. پس از Verify موفق، Challenge مصرف می‌شود.
4. کلید قبلی به `verify_only` با `verify_until` مشخص می‌رود.
5. کلید جدید `active` می‌شود.
6. رخدادهای Challenge و چرخش در همان batch ثبت می‌شوند.

`verify_until` باید توسط لایه orchestration از cutoff تمام Leaseهای pin‌شده به کلید قبلی محاسبه شود؛ این سرویس خودش هیچ Leaseای را آزاد یا نهایی نمی‌کند. تا وقتی آن محاسبه و اتصال Lease کامل نشده، سرویس نباید از مقدار دلخواه برای Production استفاده کند.

## ابطال

ابطال، Challengeهای pending را terminal می‌کند، همه کلیدهای غیر revoked را revoked می‌کند و سپس Source را revoked می‌کند. تمام این تغییرات و رخدادهای audit در یک batch قرار می‌گیرند. ابطال، وضعیت رزروهای quota یا تسویه را تغییر نمی‌دهد.

## مرزهای ایمنی

- این سرویس به Worker/Account واقعی Cloudflare متصل نیست و API مدیریتی Cloudflare را فراخوانی نمی‌کند.
- هیچ route عمومی یا Telegram command به آن متصل نیست.
- هیچ Stream Lease صادر یا تغییر نمی‌کند.
- هیچ Usage یا Final Watermark را نمی‌پذیرد.
- Source/Key فعال در D1 به‌تنهایی اثبات مالکیت واقعی Cloudflare Worker نیست؛ association باید در Provisioner احراز‌شده انجام شود.
- آزمایش واقعی Secret persistence یا API provisioning نیازمند تأیید جداگانه کاربر و منابع آزمایشی کاملاً تازه است.

## بازیابی عملیات ناقص و رقابت هم‌زمان

- تکمیل یک Challenge از کلید dedupe ثابت مبتنی بر `challenge_id` برای تمام رخدادهای همان transition استفاده می‌کند؛ دو درخواست هم‌زمان با operation ID متفاوت نمی‌توانند رخدادهای تکراری ثبت کنند. درخواست بازنده باید conflict/rejected تلقی شود و وضعیت نهایی D1 خوانده شود.
- ابطال از کلیدهای dedupe ثابت مبتنی بر Source و Key استفاده می‌کند تا دو ابطال هم‌زمان، رخدادهای تکراری نسازند.
- عملیات Enrollment و Rotation اکنون `operationId` یکتا و fingerprint درخواست دارند. caller باید پیش از فراخوانی، `sourceInstanceId`، `keyId`، `challengeId` و nonce تصادفی ۳۲ بایتی را تولید و در فضای امن Provisioner تا پایان عملیات نگه دارد.
- nonce خام در D1 ذخیره نمی‌شود؛ فقط SHA-256 آن ثبت می‌شود. در retry دقیقاً همان `operationId`، شناسه‌ها، nonce، کلید عمومی و TTL باید ارسال شوند. درخواست یکسان همان Challenge و `expiresAt` اولیه را برمی‌گرداند؛ استفاده دوباره از operationId با payload متفاوت با `idempotency_conflict` رد می‌شود.
- اگر پاسخ Enrollment گم شود و caller داده‌های پایدار درخواست را از دست داده باشد، نباید nonce یا شناسه تازه را با همان operationId ارسال کند. اگر Source قابل بازیابی نیست، با شناسه‌ای که از قبل می‌داند آن را با `revokeDataPlaneSource` پاک‌سازی کند و Enrollment جدید را با operationId و شناسه‌های جدید آغاز کند.
- تکمیل Challenge نیز `completion operationId` و fingerprint امضا/nonce/پنجره verify را ثبت می‌کند. retry دقیق همان تکمیل، حتی پس از تغییر وضعیت بعدی Source یا گذشت زمان Challenge، نتیجه قبلی را برمی‌گرداند؛ operationId متفاوت یا payload متفاوت برای Challenge مصرف‌شده رد می‌شود.
- کلیدهای idempotency و fingerprintها فقط داده‌های غیرمحرمانه‌اند؛ private key و nonce خام هرگز در D1 ثبت نمی‌شوند.
- ابطال Source در وضعیت provisioning نیز مسیر پاک‌سازی کلید pending و Challenge باز را فراهم می‌کند؛ این عملیات reservation یا Usage را تغییر نمی‌دهد.
