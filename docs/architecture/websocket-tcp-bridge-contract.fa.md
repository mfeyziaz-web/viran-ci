# قرارداد اولیه پل دوطرفه WebSocket و TCP

تاریخ: 2026-12-09

## دامنه

این مرحله فقط یک primitive آزمایشی برای اتصال یک WebSocket پذیرفته‌شده به یک TCP socket از قبل بازشده و مجاز ایجاد می‌کند. این کد:
- endpoint عمومی یا route اضافه نمی‌کند؛
- WebSocket Upgrade را خودش انجام نمی‌دهد؛
- احراز هویت، VLESS parsing، DNS، Destination Policy یا TCP socket creation را انجام نمی‌دهد؛
- usage accounting، Lease، signature یا Final Watermark تولید نمی‌کند؛
- به `src/index.ts` متصل نیست.

## سیاست محدودیت‌ها

مقادیر پیش‌فرض prototype:
- حداکثر هر پیام ورودی WebSocket: 64 KiB؛
- صف جهت WebSocket به TCP: حداکثر 1 MiB و 64 قطعه؛
- سقف buffer خروجی WebSocket: 1 MiB بر اساس `bufferedAmount`؛
- قطعه TCP بزرگ‌تر از سقف پیام، پیش از ارسال به چند پیام باینری تقسیم می‌شود.

این اعداد فقط سقف‌های محافظه‌کارانه prototype هستند و هنوز با benchmark واقعی Cloudflare یا شبکه مشتری اعتبارسنجی نشده‌اند.

## رفتار دو جهت

### WebSocket به TCP
1. فقط داده باینری ArrayBuffer یا ArrayBufferView پذیرفته می‌شود.
2. پیام متنی یا نوع داده ناشناخته با Close Code 1003 رد می‌شود.
3. پیام بزرگ‌تر از حد تعیین‌شده با 1009 رد می‌شود.
4. داده در صف bounded کپی می‌شود.
5. TCP writer به‌صورت ترتیبی و با await می‌نویسد تا backpressure writable رعایت شود.
6. پرشدن byte یا chunk limit باعث خاتمه fail-closed با 1013 می‌شود؛ داده‌های باقی‌مانده در صف ممکن است در این خاتمه دور ریخته شوند و نباید به‌عنوان داده تحویل‌شده یا مصرف قطعی حساب شوند.

### TCP به WebSocket
1. داده TCP از ReadableStream خوانده می‌شود.
2. قطعات بزرگ به پیام‌های کوچک‌تر تقسیم می‌شوند.
3. پیش از هر send، مقدار `bufferedAmount + messageBytes` بررسی می‌شود.
4. عبور از سقف خروجی باعث خاتمه با 1013 می‌شود.
5. بازگشت موفق `send()` اثبات تحویل به کلاینت نیست؛ این primitive هیچ ادعای delivery یا accounting نمی‌کند.

## Lifecycle و خطا

- هر close، error، EOF یا خطای read/write هر دو سمت را خاتمه می‌دهد.
- این prototype half-close را پشتیبانی نمی‌کند؛ WebSocket پروتکل نیمه‌بستن TCP را به‌صورت مستقیم منعکس نمی‌کند. تا طراحی و تست مستقل، هر EOF به خاتمه کامل relay منجر می‌شود.
- در خاتمه خطا، داده‌های باقیمانده صف پاک می‌شوند و هیچ Watermark یا مصرف نهایی ثبت نمی‌شود.
- Close reason کوتاه و عمومی است؛ اطلاعات حساس یا مقصد شبکه در آن قرار نمی‌گیرد.
- کدهای close استفاده‌شده: 1000 برای پایان عادی، 1003 برای نوع پیام پشتیبانی‌نشده، 1009 برای پیام بیش‌ازحد بزرگ، 1011 برای خطای داخلی، 1013 برای فشار بیش از ظرفیت.

## معیار پذیرش

پیش از هر اتصال به route یا VLESS:
- تست دو جهت و ترتیب بایت‌ها؛
- تقسیم chunk خروجی؛
- رد متن و پیام بزرگ؛
- overflow صف و سقف `bufferedAmount`;
- EOF و خاتمه هر دو transport؛
- بررسی نبود promise rejection رهاشده و listener باقی‌مانده.

تست‌های Vitest/Worker Runtime فقط منطق primitive را اثبات می‌کنند. آن‌ها Edge egress، TCP reachability، کیفیت شبکه، تضمین تحویل WebSocket یا قابلیت اجرای پایدار روی پلن Free را اثبات نمی‌کنند.
