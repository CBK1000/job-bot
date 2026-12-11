const { getBrowser, closeBrowser } = require('./submitters/_browser');
const filler = require('./submitters/_filler');

(async () => {
    const browser = await getBrowser();
    const page = await browser.newPage();
    await page.goto('https://job-boards.greenhouse.io/embed/job_app?for=datadog&token=7834547', { waitUntil: 'networkidle2', timeout: 45000 });
    await new Promise(r => setTimeout(r, 3000));

    const result = await filler.fillByLabelText(page, '\\bgender\\b', 'Male');
    console.log('fillByLabelText →', result);
    await new Promise(r => setTimeout(r, 1500));

    const after = await page.evaluate(() => ({
        inputValue: document.querySelector('#gender')?.value,
        singleValue: document.querySelector('[class*=select__single-value]')?.textContent,
        placeholder: document.querySelector('#react-select-gender-placeholder')?.textContent,
    }));
    console.log('After fill:', after);

    await closeBrowser();
})();
