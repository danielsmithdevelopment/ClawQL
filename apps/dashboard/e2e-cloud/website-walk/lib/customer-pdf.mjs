/** A three-page PDF printed by Chrome, like one a customer would export themselves. */
import { randomInt } from "node:crypto";

export const ANSWER_PAGE = 3;
export const QUESTION = "What is the gate code word for the Harbor Lane warehouse?";

/** New every run, so neither the model nor an old index can know it. */
export function newAnswerWord() {
  const letters = "bcdfghjklmnprstvwz";
  const vowels = "aeiou";
  const pair = () => letters[randomInt(letters.length)] + vowels[randomInt(vowels.length)];
  return `${pair()}${pair()}${pair()}${pair()}x`;
}

export function pdfPages(answerWord) {
  return [
    [
      "Harbor Lane site handbook",
      "This handbook is for staff who open and close the building. It covers opening hours, deliveries and who to call.",
      "The building opens at 7 in the morning on weekdays and stays closed on public holidays.",
    ],
    [
      "Deliveries",
      "Deliveries arrive at the north dock between 9 and 11. Drivers must show a delivery note before unloading.",
      "Pallets taller than two metres go in bay four. Report damaged goods to the shift lead the same day.",
    ],
    [
      "Entry and security",
      `The gate code word for the Harbor Lane warehouse is ${answerWord}. Say it to the guard on arrival.`,
      "Visitors sign the book at the front desk and wear a badge at all times.",
    ],
  ];
}

export async function writeCustomerPdf(browser, path, answerWord) {
  const page = await browser.newPage();
  const sections = pdfPages(answerWord).map(
    ([title, ...paragraphs]) =>
      `<section><h1>${title}</h1>${paragraphs.map((p) => `<p>${p}</p>`).join("")}</section>`
  );
  await page.setContent(
    `<style>body{font:14pt/1.6 Arial,sans-serif}section{break-after:page}section:last-child{break-after:auto}</style>${sections.join("")}`
  );
  await page.pdf({ path, format: "A4", margin: { top: "25mm", left: "22mm", right: "22mm" } });
  await page.close();
}
