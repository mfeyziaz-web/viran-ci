# اتصال Replay Store به احراز هویت Provisioner

**وضعیت:** آداپتور runtime و آزمون یکپارچه در محیط محلی Worker؛ بدون route شبکه‌ای و بدون Production binding.

## مسئولیت آداپتور

ماژول `src/services/data-plane-provisioner-replay-store.ts` قرارداد
`DataPlaneProvisionerReplayStore` را به کلاس `ProvisionerReplayDO` متصل می‌کند.

- شناسه Durable Object از نام ثابت `viran-provisioner-replay-v1` ساخته می‌شود.
- این نام ثابت است و از Header، body یا شناسه ارسالی کاربر گرفته نمی‌شود.
- کلید مرکب داخل DO همچنان شامل Provisioner ID، Worker audience، key ID و nonce است.
- خطاهای DO به verifier منتقل می‌شوند تا verifier مطابق قرارداد fail-closed عمل کند.
- آداپتور هیچ داده درخواست، امضا یا کلید خصوصی را ذخیره نمی‌کند.

## آزمون یکپارچه

آزمون‌ها از binding محیط محلی `test` استفاده می‌کنند و مسیر زیر را به‌صورت واقعی در Worker runtime اجرا می‌کنند:

1. ساخت کلید موقت Ed25519 در تست؛
2. امضای درخواست با primitive موجود؛
3. اعتبارسنجی امضا با verifier موجود؛
4. claim اتمیک nonce از طریق آداپتور و Durable Object SQLite؛
5. ارسال مجدد همان درخواست از طریق یک آداپتور مستقل و انتظار `replay_detected`؛
6. اجرای ۲۰ اعتبارسنجی هم‌زمان و اثبات اینکه دقیقاً یک درخواست پذیرفته می‌شود.

## محدودیت‌ها

این تغییر فقط اتصال verifier به replay store را در سطح سرویس و تست یکپارچه می‌کند. هنوز:

- هیچ HTTP route یا endpoint اضافه نشده است؛
- هیچ header parsing یا raw-body hashing در handler شبکه‌ای انجام نمی‌شود؛
- کلید عمومی Provisioner به تنظیمات تحت کنترل Worker متصل نشده است؛
- کلید خصوصی Provisioner تولید یا توزیع نشده است؛
- binding یا migration محیط Production اضافه نشده است؛
- هیچ حساب یا منبع واقعی Cloudflare تغییر نکرده است.

بنابراین این PR به‌تنهایی مرز احراز هویت Production ایجاد نمی‌کند و فعال‌سازی مسیر عمومی همچنان ممنوع است.
