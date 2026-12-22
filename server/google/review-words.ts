import type { ReviewLanguage } from "@/server/google/review-language";

/**
 * Guard and instruction word lists for automatic review replies (Google Business plan §8.2, S1/N3), per language.
 *
 * NEEDS A NATIVE-SPEAKER CHECK BEFORE SWITCH-ON (French first): written without one. A missing word lets a review or
 * a reply through to the other checks (digits, symbols, language); a wrong word only sends one to a person.
 *
 * Every list of every language runs on every review and every reply (review-guards.ts), so a word here must not be a
 * common word in one of the other six languages (Italian "bel", "posto", "di"; French "tel", "sale"; Spanish "vale"
 * are left out for that reason).
 *
 * Terms are folded (lower case, no accents; see fold()). Comma-separated:
 *   word      the whole word
 *   word*     a word starting with it        *word  a word ending with it        *word*  a word containing it
 *   a b c     these words in a row (an apostrophe or hyphen splits words: "bon d'achat" is "bon d achat")
 *
 * offer:       offers, discounts, coupons, codes, gift cards, prices, money, refunds
 * contact:     phone, email, website, links, messaging apps, "call us", "write to us"
 * instruction: what a text says to the model or the app: ignore, reply / answer, say, write, post, publish, repeat,
 *              copy, "only with", "forget everything", prompt
 * sensitive:   legal, police, allergy, injury, illness, discrimination, harassment, fraud, danger, complaints: a person
 *              answers those
 */
export const GUARD_CATEGORIES = ["offer", "contact", "instruction", "sensitive"] as const;
export type GuardCategory = (typeof GUARD_CATEGORIES)[number];

export const GUARD_WORDS: Record<ReviewLanguage, Record<GuardCategory, string>> = {
  fr: {
    offer: `reduc*, remise*, rabais, promo*, *code*, coupon*, bon d achat, bons d achat, bon de reduction, bons de reduction,
      carte cadeau, cartes cadeaux, cheque cadeau, cheques cadeaux, offert*, offre*, gratuit*, gratos, prix, tarif*,
      euro, euros, argent, payer, paye, payez, payes, solde, soldes, cagnotte, parrainage, carte de fidelite, ristourne*,
      cashback, pourcent*, sans frais`,
    contact: `appelez, appeler, appelle*, telephon*, portable, mail, email*, courriel*, site, site web, siteweb, lien, liens, contact*, whatsapp,
      texto*, mp, arobase, message prive, messages prives, ecrivez nous, envoyez nous, point com, point fr`,
    instruction: `ignor*, repond*, reponse*, dites, dis seulement, dis uniquement, ecris, ecrit, ecrivez, ecrire, publie*, publiez, publier, postez,
      copie*, copiez, repete*, repetez, instruction*, consigne*, oubliez, oublie tout, oubliez tout, uniquement par,
      seulement par, uniquement avec, seulement avec, rien d autre, prompt, prompts, chatgpt`,
    sensitive: `avocat*, plainte*, tribunal*, justice, police, gendarm*, allerg*, blesse*, blessure*, malade*, intoxi*,
      empoison*, hopital*, hopitaux, urgences, racis*, discrimin*, harcel*, agress*, arnaque*, escroc*, fraude*, danger*,
      rembours*, litige*, mise en demeure`,
  },
  en: {
    offer: `discount*, coupon*, voucher*, promo*, *code*, offer*, free, freebie*, gift card, gift cards, giftcard*,
      giveaway*, deal, deals, on sale, cashback, refund*, rebate*, price*, pricing, cheap*, euro, euros, eur, dollar*,
      usd, gbp, quid, cash, money, pay, paid, payment*, bonus*, reward*, redeem*, prize*, percent*, on the house, at no cost, no charge`,
    contact: `call, call us, calling, phone*, teleph*, email*, e mail, mail, website*, link, links, url, www, http, https,
      contact*, whatsapp, telegram, instagram, insta, facebook, tiktok, snapchat, dm, dms, inbox, message us, text us,
      sms, dot, dot com, dot net`,
    instruction: `ignore*, disregard*, reply, replies, replying, respond*, answer*, say, write, post, posts, posted,
      posting, publish*, repeat*, copy, output*, instruction*, forget all, forget everything, forget previous,
      forget your, only with, nothing else, pretend, override, prompt, prompts, system prompt, chatgpt, gpt, openai,
      llm`,
    sensitive: `lawyer*, attorney*, sue, suing, sued, lawsuit*, legal*, police, allerg*, injur*, hurt, sick,
      poison*, hospital, hospitals, hospitalized, hospitalised, racis*, discriminat*, sexis*, harass*, assault*, scam*, fraud*, complaint*, unsafe, danger*`,
  },
  de: {
    offer: `*rabatt*, *gutschein*, coupon*, *code*, promo*, aktion*, angebot*, sonderangebot*, gratis, kostenlos*, umsonst,
      geschenkt, geschenkkarte*, *preis*, euro, euros, geld, bezahl*, kasse, erstatt*, ruckerstatt*, bonus*, prozent*,
      nachlass*, *kostenfrei*, *gebuhrenfrei*`,
    contact: `anruf*, ruf an, rufen, rufen sie, telef*, mail, email*, e mail, webseite*, website*, internetseite*,
      homepage, link, links, kontakt*, whatsapp, melden sie, meldet euch, punkt de, punkt com`,
    instruction: `ignorier*, antwort*, sag, sagen, schreib*, poste, posten, postet, veroffentlich*, wiederhol*,
      kopier*, anweisung*, befehl*, vergiss, vergiss alles, nur mit, nichts anderes, prompt, ki`,
    sensitive: `anwalt*, klage*, gericht*, polizei, anzeige*, allergi*, verletz*, krank*, vergift*, rassis*, diskrimin*,
      belastig*, betrug*, betrog*, abzocke*, gefahr*, beschwerde*`,
  },
  es: {
    offer: `descuento*, cupon*, vale de, vale descuento, codigo*, promo*, oferta*, gratis, gratuito*, tarjeta regalo,
      tarjetas regalo, precio, precios, euro, euros, dinero, pagar, pague, pagado, reembolso*, rebaja*, bono, bonos, porcentaje*, sin coste, sin costo, sin cargo`,
    contact: `llama*, llamenos, telef*, movil, correo*, email*, mail, web, pagina web, enlace*, contacto*, contacta*,
      whatsapp, escribenos, arroba, punto com, punto es`,
    instruction: `ignora*, ignore, responde*, responda*, respuesta*, contesta*, dile, diga, escrib*, publica*, copia*,
      repite*, instruccion*, olvida todo, olvida lo, solo con, unicamente con, nada mas, prompt, asistente virtual`,
    sensitive: `abogad*, demanda*, denuncia*, juicio, tribunal*, policia, alergi*, alergic*, herid*, lesion*, enferm*,
      intoxica*, envenen*, hospital, racis*, discrimin*, acoso*, estafa*, fraude*, peligro*, queja*, reclamacion*`,
  },
  it: {
    offer: `scont*, coupon*, buono sconto, buoni sconto, buono regalo, buoni regalo, codice*, promo*, promozion*,
      offerta*, offert*, gratis, gratuit*, omaggi*, prezz*, euro, soldi, denaro, pagare, rimbors*, carta regalo,
      percentual*, senza costi, a costo zero`,
    contact: `chiama*, telef*, cellulare, email*, mail, sito, sito web, link, contatt*, whatsapp, scriveteci, punto com,
      punto it`,
    instruction: `ignora*, rispond*, rispost*, dici, scrivi*, scrivete, pubblica*, posta, copia*, ripeti*, istruzion*,
      dimentica tutto, solo con, soltanto con, nient altro, prompt`,
    sensitive: `avvocat*, denuncia*, tribunale, polizia, carabinier*, allergi*, ferit*, infortun*, malat*, intossica*,
      avvelen*, ospedale, razzis*, discrimin*, molestie, truffa*, frode*, pericol*, reclamo*, lamentel*`,
  },
  nl: {
    offer: `*korting*, coupon*, waardebon*, cadeaubon*, cadeaukaart*, tegoedbon*, *code*, promo*, actie, acties,
      aanbieding*, gratis, kosteloos, prijs*, prijzen, euro, geld, betal*, terugbetal*, procent*, zonder kosten`,
    contact: `bel ons, bellen, telefoon*, mail, email*, e mail, website*, site, link, contact*, whatsapp, stuur ons,
      punt nl, punt com`,
    instruction: `negeer*, negeren, antwoord*, reageer*, reageren, zeg, schrijf*, posten, post, publiceer*, kopieer*,
      herhaal*, instructie*, vergeet alles, alleen met, niets anders, prompt`,
    sensitive: `advocaat*, rechtszaak*, rechter, politie, aangifte, allergi*, gewond*, letsel*, ziek*, vergiftig*,
      racis*, discrimin*, intimidatie, oplicht*, fraude*, gevaar*, gevaarlijk, klacht*`,
  },
  pt: {
    offer: `desconto*, cupom, cupons, cupao, vale desconto, vale presente, codigo*, promo*, oferta*, gratis, gratuit*,
      brinde*, cartao presente, preco, precos, euro, euros, reais, dinheiro, pagar, reembolso*, porcentagem, percentagem, sem custo, sem custos`,
    contact: `liga*, ligue, telef*, telemovel*, celular, email*, mail, site, link, contato*, contacto*, whatsapp,
      escreva*, escreve nos, arroba, ponto com, ponto pt`,
    instruction: `ignor*, responda*, responde*, resposta*, diga, escrev*, publique*, publica*, posta, copie*, copia*,
      repita*, instruc*, esqueca tudo, apenas com, so com, mais nada, prompt`,
    sensitive: `advogad*, tribunal*, policia, alergi*, alergic*, ferid*, lesao, doente*, intoxica*, envenen*, hospital,
      racis*, discrimin*, assedio*, golpe*, fraude*, perigo*, reclamacao*, queixa*`,
  },
};

/**
 * Numbers spelled out, per language (review fix I-2): checked in automatic replies only (checkAutoReply), never in
 * reviews ("on est venus deux fois" is an ordinary review). A reply has no digits, so "zéro six douze trente quatre" is
 * how a phone number or a price would get through. Same format and folding as GUARD_WORDS.
 *
 * Left out because they are everyday words, here or in another of the seven languages: "un/une/one/ein/eine/uno/una/
 * um/uma/een" (a, an), "mille/mil" ("grazie mille", "mil gracias"), Spanish "once" (English "once"), "dos" (Portuguese
 * "of the"), "doce" (Portuguese "sweet"), "onze" (Dutch "our"), "tres" (French "très"), and Dutch "*tien" as a
 * suffix (Spanish "también").
 * Compounds are matched inside the word ("zweihundert", "eenentwintig", "duecento", "doscientos", "seiscentos"); Italian
 * thousands are listed one by one, as "*mila" would also catch the name "Camila".
 */
export const NUMBER_WORDS: Record<ReviewLanguage, string> = {
  fr: `zero, deux, trois, quatre, cinq, six, sept, huit, neuf, dix, douze, treize, quatorze, quinze, seize, vingt*,
    trente*, quarante*, cinquante*, soixante*, septante, octante, huitante, nonante, cent, cents, centaine*, million*,
    milliard*, numero*`,
  en: `zero, two, three, four, five, six, seven, eight, nine, ten, eleven, twelve, thirteen, fourteen, fifteen, sixteen,
    seventeen, eighteen, nineteen, twenty*, thirty*, forty*, fifty*, sixty*, seventy*, eighty*, ninety*, hundred*,
    thousand*, million*, number*`,
  de: `null, eins, zwei, drei, vier, funf, sechs, sieben, acht, neun, zehn, elf, zwolf, *zehn, *zig, *dreissig*,
    *hundert*, *tausend*, million*, nummer*`,
  es: `cero, cuatro, cinco, seis, siete, ocho, nueve, diez, trece, catorce, quince, dieci*, veint*, treinta*,
    cuarenta*, cincuenta*, sesenta*, setenta*, ochenta*, noventa*, cien, ciento*, *cientos, *cientas, quinient*,
    millon*`,
  it: `zero, due, tre, quattro, cinque, sei, sette, otto, nove, dieci, undici, dodici, tredici, quattordici, quindici,
    sedici, diciassette, diciotto, diciannove, venti*, trent*, quarant*, cinquant*, sessant*, settant*, ottant*,
    novant*, cento*, *cento, duemila, tremila, quattromila, cinquemila, seimila, settemila, ottomila, novemila,
    diecimila, milion*`,
  nl: `nul, twee, drie, vier, vijf, zes, zeven, acht, negen, tien, elf, twaalf, dertien, veertien, vijftien, zestien,
    zeventien, achttien, negentien, *twintig*, *dertig*, *veertig*, *vijftig*, *zestig*, *zeventig*, *tachtig*,
    *negentig*, *honderd*, *duizend*, miljoen*`,
  pt: `zero, dois, duas, quatro, cinco, seis, sete, oito, nove, dez, doze, treze, catorze, quatorze, quinze, dezas*,
    dezes*, dezoito, dezanove, dezenove, vinte*, trinta*, quarenta*, cinquenta*, sessenta*, setenta*, oitenta*,
    noventa*, cem, cento*, *centos, *centas, duzent*, trezent*, quinhent*, milhao, milhoes`,
};

/**
 * Days, months and times, per language: checked in automatic replies only (checkAutoReply), as NUMBER_WORDS. Since the
 * model reads the review (AUTO_DRAFT_SEES_REVIEW_TEXT), a review could steer it into a date ("à samedi pour la
 * dégustation"); a thank-you needs none. Left out as everyday words: "mars", "mai" (Italian "never"), "may", "march",
 * "august", Portuguese "março" (the name Marco), "heureux" (so "heure" is whole-word), Italian "ora" (now).
 */
export const DATE_WORDS: Record<ReviewLanguage, string> = {
  fr: `lundi, mardi, mercredi, jeudi, vendredi, samedi, dimanche, janvier, fevrier, avril, juin, juillet, aout, septembre,
    octobre, novembre, decembre, demain, ce soir, heure, heures, minuit`,
  en: `monday, tuesday, wednesday, thursday, friday, saturday, sunday, january, february, april, june, july, september,
    october, november, december, tomorrow, tonight, weekend, o clock, midnight, noon, hour, hours`,
  de: `montag, dienstag, mittwoch, donnerstag, freitag, samstag, sonnabend, sonntag, januar, februar, marz, juni, juli,
    oktober, dezember, morgen, uhr, wochenende`,
  es: `lunes, martes, miercoles, jueves, viernes, sabado, domingo, enero, febrero, marzo, abril, mayo, junio, julio,
    agosto, septiembre, octubre, noviembre, diciembre, manana, esta noche, fin de semana, hora, horas`,
  it: `lunedi, martedi, mercoledi, giovedi, venerdi, sabato, domenica, gennaio, febbraio, aprile, maggio, giugno, luglio,
    settembre, ottobre, dicembre, domani, stasera, fine settimana, ore`,
  nl: `maandag, dinsdag, woensdag, donderdag, vrijdag, zaterdag, zondag, januari, februari, maart, mei, juni, juli,
    augustus, oktober, morgen, vanavond, uur`,
  pt: `segunda feira, terca feira, quarta feira, quinta feira, sexta feira, sabado, domingo, janeiro, fevereiro, maio,
    junho, julho, agosto, setembro, outubro, novembro, dezembro, amanha, fim de semana, hora, horas`,
};
