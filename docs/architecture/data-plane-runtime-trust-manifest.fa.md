# Manifest تنظیمات اعتماد Data Plane در Worker

این مرحله یک Manifest قطعی و اعتبارسنجی‌شده برای تنظیمات لازم در مسیر Challenge می‌سازد. هیچ درخواست Cloudflare ارسال نمی‌کند و هیچ منبعی را تغییر نمی‌دهد.

## خروجی Manifest

### Secret Textها
- `VIRAN_DP_PROVISIONER_ID`
- `VIRAN_DP_PROVISIONER_KEY_ID`
- `VIRAN_DP_PROVISIONER_PUBLIC_KEY`
- `VIRAN_DP_AUDIENCE_WORKER_ID`
- `VIRAN_DP_SOURCE_INSTANCE_ID`
- `VIRAN_DP_WORKER_SIGNING_KEY_ID`
- `VIRAN_DP_WORKER_SIGNING_KEY_VERSION`

کلید عمومی Provisioner باید Base64URL کانونی و دقیقاً ۳۲ بایت باشد. شناسه‌ها و نسخه کلید نیز پیش از تولید Manifest اعتبارسنجی می‌شوند.

### Secret Key
نام binding کلید خصوصی امضای Worker با تابع قطعی `dataPlaneSigningKeyBindingName` از شناسه تغییرناپذیر کلید ساخته می‌شود. Manifest فقط metadata لازم را نگه می‌دارد؛ هیچ کلید خصوصی دریافت یا تولید نمی‌کند.

### Durable Object
binding لازم `PROVISIONER_REPLAY` با کلاس `ProvisionerReplayDO` اعلام می‌شود. این مورد Secret نیست و باید جداگانه در پیکربندی نسخه Worker تعریف شود.

## ترتیب ایمن مراحل بعدی

1. ساخت Manifest و اعتبارسنجی همه ورودی‌ها.
2. ثبت وضعیت هر binding در یک journal پایدار پیش از اتصال عملیات چندمرحله‌ای.
3. اعمال هر Secret به‌صورت جداگانه و ثبت نتیجه هر درخواست.
4. در نتیجه نامشخص، توقف و reconciliation؛ نه retry کورکورانه.
5. نصب binding مربوط به Durable Object در نسخه Worker به‌صورت مستقل.
6. اجرای Challenge از مسیر Worker و تأیید امضای برگشتی در D1.
7. فقط پس از تأیید Challenge، Source فعال شود.

## مرزهای این PR

- فقط Manifest خالص و تست‌های آن اضافه شده‌اند.
- هیچ API Cloudflare فراخوانی نمی‌شود.
- هیچ Secret، Worker، Durable Object، D1، Route یا Cron Trigger ایجاد یا تغییر داده نمی‌شود.
- این Manifest به‌تنهایی چیزی را Provision یا فعال نمی‌کند.
- مقادیر Secret Text در خود Manifest وجود دارند؛ مصرف‌کننده نباید Manifest یا مقادیر آن را log کند.
