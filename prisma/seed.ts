import { DocumentStatus, DocumentType, InternshipStatus, Prisma, PrismaClient, Role, VacancyType, VacancyStatus, VacancyModality } from '@prisma/client';
import bcrypt from 'bcrypt';
import fs from 'fs/promises';
import path from 'path';
import {
  buildTceAddendumFileBaseName,
  buildTceAddendumTemplateData,
  buildTceFileBaseName,
  buildTceTemplateData,
  convertDocxBufferToPdf,
  generateTceAddendumDocxBuffer,
  generateTceDocxBuffer,
} from '../src/lib/tce-document';

const prisma = new PrismaClient();

const Course = {
  BSI: 'BSI',
  LIC_QUIMICA: 'LIC_QUIMICA',
  ENG_MECANICA: 'ENG_MECANICA',
  TEC_ADM_INTEGRADO: 'TEC_ADM_INTEGRADO',
  TEC_ELETRO_INTEGRADO: 'TEC_ELETRO_INTEGRADO',
  TEC_INFO_INTEGRADO: 'TEC_INFO_INTEGRADO',
  TEC_QUIMICA_INTEGRADO: 'TEC_QUIMICA_INTEGRADO',
  TEC_AUTOMACAO_SUBSEQUENTE: 'TEC_AUTOMACAO_SUBSEQUENTE',
  TEC_ELETRO_CONCOMITANTE: 'TEC_ELETRO_CONCOMITANTE',
  TEC_MECANICA_CONCOMITANTE: 'TEC_MECANICA_CONCOMITANTE',
  TEC_QUIMICA_CONCOMITANTE: 'TEC_QUIMICA_CONCOMITANTE',
} as const;

// Mesma regra de src/lib/file-upload.ts (getUploadDir): fora de public/
function getUploadsDir(): string {
  return process.env.UPLOAD_DIR?.trim()
    ? path.resolve(process.cwd(), process.env.UPLOAD_DIR.trim())
    : path.join(process.cwd(), 'storage', 'documents');
}

// Grava um PDF no diretório de uploads e devolve o caminho salvo no banco
async function savePdf(internshipId: string, documentType: string, pdf: Buffer): Promise<string> {
  const uploadsDir = getUploadsDir();
  await fs.mkdir(uploadsDir, { recursive: true });

  const filename = `${internshipId}_${documentType}_${Date.now()}.pdf`;
  await fs.writeFile(path.join(uploadsDir, filename), pdf);

  return `/uploads/documents/${filename}`;
}

// PDF genérico: só como reserva, quando não dá para gerar o documento
async function copyExamplePdf(internshipId: string, documentType: string): Promise<string | null> {
  try {
    const samplePdfPath = path.join(process.cwd(), 'public/templates/sample-document.pdf');
    return await savePdf(internshipId, documentType, await fs.readFile(samplePdfPath));
  } catch (error) {
    console.error('❌ Erro ao copiar PDF de exemplo:', error);
    return null;
  }
}

// TCE + PAE gerado pelo próprio sistema, com os dados do estágio (mesmo fluxo do "Baixar PDF oficial").
// No Agente Integrador, simula o TCE que o agente emitiria (o tipo sai como "Agente Integrador").
async function generateTcePdf(internshipId: string, documentType = 'SIGNED_CONTRACT'): Promise<string | null> {
  try {
    const internship = await prisma.internship.findUniqueOrThrow({
      where: { id: internshipId },
      include: { student: { include: { user: { select: { email: true } } } } },
    });
    const courses = await prisma.availableCourse.findMany({ select: { code: true, name: true } });
    const courseNameMap = Object.fromEntries(courses.map((course) => [course.code, course.name]));

    const templateData = await buildTceTemplateData(internship, courseNameMap);
    const docxBuffer = await generateTceDocxBuffer(templateData);
    const pdf = await convertDocxBufferToPdf(docxBuffer, buildTceFileBaseName(internship.student.name));

    return await savePdf(internshipId, documentType, pdf);
  } catch (error) {
    console.warn('⚠️  Não foi possível gerar o TCE (LibreOffice instalado?). Usando o PDF de exemplo.', error);
    return copyExamplePdf(internshipId, documentType);
  }
}

// Modelos oficiais do sistema em PDF (relatório periódico, TRE e RFE), convertidos uma vez
const OFFICIAL_TEMPLATES: Record<string, string> = {
  PERIODIC_REPORT: 'public/templates/modelo-relatorio-periodico.docx',
  TRE: 'public/templates/tre-template.docx',
  RFE: 'public/templates/rfe-orientacoes.pdf',
  PARECER_AVALIATIVO: 'public/templates/parecer-avaliativo-template.docx',
  TERMINATION_TERM: 'public/templates/termination-term-template.docx',
};
const officialTemplatePdfCache = new Map<string, Buffer>();

async function copyOfficialTemplatePdf(internshipId: string, documentType: string): Promise<string | null> {
  try {
    let pdf = officialTemplatePdfCache.get(documentType);
    if (!pdf) {
      const templatePath = path.join(process.cwd(), OFFICIAL_TEMPLATES[documentType]);
      const file = await fs.readFile(templatePath);
      pdf = templatePath.endsWith('.pdf')
        ? file
        : await convertDocxBufferToPdf(file, documentType.toLowerCase());
      officialTemplatePdfCache.set(documentType, pdf);
    }
    return await savePdf(internshipId, documentType, pdf);
  } catch (error) {
    console.warn(`⚠️  Não foi possível usar o modelo oficial de ${documentType}. Usando o PDF de exemplo.`, error);
    return copyExamplePdf(internshipId, documentType);
  }
}

// PDF simples de uma página (Helvetica), para documentos que vêm de fora do sistema
function buildSimplePdf(title: string, lines: string[]): Buffer {
  const esc = (text: string) => text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const body = [
    `BT /F1 16 Tf 72 770 Td (${esc(title)}) Tj /F1 11 Tf`,
    ...lines.map((line, index) => `0 ${index === 0 ? -36 : -18} Td (${esc(line)}) Tj`),
    'ET',
  ].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    `<< /Length ${Buffer.byteLength(body, 'latin1')} >>\nstream\n${body}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

async function loadInternshipForDocuments(internshipId: string) {
  return prisma.internship.findUniqueOrThrow({
    where: { id: internshipId },
    include: { student: { include: { user: { select: { email: true } } } } },
  });
}

const formatSeedDate = (date: Date | null) => (date ? date.toISOString().slice(0, 10).split('-').reverse().join('/') : '');

// TCE Aditivo gerado pelo sistema (mesmo fluxo do download do termo de prorrogação)
async function generateAddendumPdf(internshipId: string): Promise<string | null> {
  try {
    const internship = await loadInternshipForDocuments(internshipId);
    const courses = await prisma.availableCourse.findMany({ select: { code: true, name: true } });
    const courseNameMap = Object.fromEntries(courses.map((course) => [course.code, course.name]));
    const templateData = await buildTceAddendumTemplateData(internship, courseNameMap);
    const docxBuffer = await generateTceAddendumDocxBuffer(templateData);
    const pdf = await convertDocxBufferToPdf(docxBuffer, buildTceAddendumFileBaseName(internship.student.name));
    return await savePdf(internshipId, 'EXTENSION_TERM', pdf);
  } catch (error) {
    console.warn('⚠️  Não foi possível gerar o TCE Aditivo. Usando o PDF de exemplo.', error);
    return copyExamplePdf(internshipId, 'EXTENSION_TERM');
  }
}

// Comprovante de seguro (vem da empresa) e Declaração Final (enviada pela Agência): simulados
async function generateSimulatedPdf(internshipId: string, documentType: 'LIFE_INSURANCE' | 'FINAL_DECLARATION') {
  const internship = await loadInternshipForDocuments(internshipId);
  const period = `${formatSeedDate(internship.startDate)} a ${formatSeedDate(internship.endDate)}`;
  const pdf = documentType === 'LIFE_INSURANCE'
    ? buildSimplePdf('Comprovante de Seguro de Vida (simulado)', [
        `Segurado: ${internship.student.name}`,
        `Seguradora: ${internship.insuranceCompany ?? ''}`,
        `Apólice: ${internship.insurancePolicyNumber ?? ''}`,
        `Vigência: ${period}`,
        `Estipulante: ${internship.companyName}`,
      ])
    : buildSimplePdf('Declaração de Realização de Estágio', [
        'Instituto Federal Fluminense - Campus Itaperuna - Agência de Oportunidades',
        `Declaramos que ${internship.student.name}, matrícula ${internship.student.matricula},`,
        `realizou estágio não obrigatório na empresa ${internship.companyName},`,
        `no período de ${period}, com carga horária de ${internship.weeklyHours}h semanais.`,
        'Documento simulado para demonstração do sistema.',
      ]);
  return savePdf(internshipId, documentType, pdf);
}

// Arquivo de cada tipo de documento: gerado pelo sistema, modelo oficial ou simulado
async function documentFile(internshipId: string, documentType: string): Promise<string | null> {
  switch (documentType) {
    case 'SIGNED_CONTRACT':
      return generateTcePdf(internshipId);
    case 'TCE':
      return generateTcePdf(internshipId, 'TCE');
    case 'EXTENSION_TERM':
      return generateAddendumPdf(internshipId);
    case 'LIFE_INSURANCE':
    case 'FINAL_DECLARATION':
      return generateSimulatedPdf(internshipId, documentType);
    default:
      return copyOfficialTemplatePdf(internshipId, documentType);
  }
}

// Base dos estágios de demonstração de status/substatus (dados fictícios)
const SCENARIO_BASE = {
  type: 'DIRECT' as const,
  studentAddressStreet: 'Rua Coronel Ferreira',
  studentAddressNumber: '75',
  studentAddressDistrict: 'Centro',
  studentAddressCityState: 'Itaperuna/RJ',
  studentAddressCep: '28300-030',
  studentPhone: '(22) 99700-1000',
  studentCpf: '10020030040',
  studentCourse: 'BSI',
  studentCoursePeriod: '6º período',
  studentSchoolYear: '2026',
  companyName: 'Nuvem Azul Tecnologia Ltda',
  companyCnpj: '45678901000123',
  companyRepresentativeName: 'Renata Guimarães',
  companyRepresentativeRole: 'Diretora de Operações',
  companyAddressStreet: 'Rua Major Porphirio Henriques',
  companyAddressNumber: '300',
  companyAddressDistrict: 'Centro',
  companyAddressCityState: 'Itaperuna/RJ',
  companyAddressCep: '28300-010',
  companyEmail: 'rh@nuvemazul.com.br',
  companyPhone: '(22) 3824-7700',
  modality: 'PRESENCIAL' as const,
  weeklyHours: 20,
  dailyHours: '13:00 às 17:00',
  monthlyGrant: 900.0,
  transportationGrant: 150.0,
  advisorProfessorName: 'Prof. Dr. Carlos Eduardo Silva',
  advisorProfessorId: 'SIAPE123456',
  supervisorName: 'Thales Moura',
  supervisorRole: 'Analista de Sistemas',
  internshipSector: 'Desenvolvimento de Software',
  technicalActivities: 'Desenvolvimento de funcionalidades web, testes e documentação.',
  insuranceRequired: false,
};

type ScenarioDocument = [DocumentType, DocumentStatus];

interface Scenario {
  email: string;
  name: string;
  matricula: string;
  gender: 'MALE' | 'FEMALE';
  label: string;
  status: InternshipStatus;
  startDate: string;
  endDate: string;
  approvedAt?: string;
  documents: ScenarioDocument[];
  data?: Partial<Prisma.InternshipUncheckedCreateInput>;
}

async function createScenario(scenario: Scenario, passwordHash: string) {
  const user = await prisma.user.create({
    data: {
      email: scenario.email,
      password: passwordHash,
      role: Role.STUDENT,
      studentProfile: { create: { name: scenario.name, matricula: scenario.matricula } },
    },
    include: { studentProfile: true },
  });

  const internship = await prisma.internship.create({
    data: {
      ...SCENARIO_BASE,
      studentId: user.studentProfile!.id,
      studentGender: scenario.gender,
      status: scenario.status,
      startDate: new Date(scenario.startDate),
      endDate: new Date(scenario.endDate),
      ...insuranceData(scenario.startDate, scenario.endDate),
      approvedAt: scenario.approvedAt ? new Date(scenario.approvedAt) : null,
      ...scenario.data,
    },
  });

  for (const [type, status] of scenario.documents) {
    const fileUrl = await documentFile(internship.id, type);
    await prisma.document.create({ data: { type, status, internshipId: internship.id, fileUrl } });
  }
}

const APPROVED_DOC = DocumentStatus.APPROVED;
const PENDING_DOC = DocumentStatus.PENDING_ANALYSIS;

// Um estágio para cada substatus exibido pelo sistema (ver src/lib/internship-substatus.ts)
const STATUS_SCENARIOS: Scenario[] = [
  {
    email: 'beatriz.nogueira@estudante.iff.edu.br', name: 'Beatriz Nogueira Alves', matricula: '20241016', gender: 'FEMALE',
    label: 'APROVADO - TCE/PAE em análise', status: InternshipStatus.APPROVED,
    startDate: '2026-12-21', endDate: '2027-06-21', approvedAt: '2026-11-26',
    documents: [[DocumentType.SIGNED_CONTRACT, PENDING_DOC]],
  },
  {
    email: 'diego.ramos@estudante.iff.edu.br', name: 'Diego Ramos Teixeira', matricula: '20241017', gender: 'MALE',
    label: 'APROVADO - Aguardando data de início', status: InternshipStatus.APPROVED,
    startDate: '2027-01-04', endDate: '2027-07-04', approvedAt: '2026-11-20',
    documents: [[DocumentType.SIGNED_CONTRACT, APPROVED_DOC]],
  },
  {
    email: 'eduarda.pinto@estudante.iff.edu.br', name: 'Eduarda Pinto Moraes', matricula: '20241018', gender: 'FEMALE',
    label: 'APROVADO - Pronto para iniciar', status: InternshipStatus.APPROVED,
    startDate: '2026-12-01', endDate: '2027-06-01', approvedAt: '2026-11-18',
    documents: [[DocumentType.SIGNED_CONTRACT, APPROVED_DOC]],
  },
  {
    email: 'felipe.cunha@estudante.iff.edu.br', name: 'Felipe Cunha Barros', matricula: '20241019', gender: 'MALE',
    label: 'APROVADO - Aguardando Seguro (seguro exigido)', status: InternshipStatus.APPROVED,
    startDate: '2027-01-11', endDate: '2027-07-11', approvedAt: '2026-11-27',
    documents: [[DocumentType.SIGNED_CONTRACT, APPROVED_DOC]],
    data: { insuranceRequired: true },
  },
  {
    email: 'gabriela.lopes@estudante.iff.edu.br', name: 'Gabriela Lopes Vieira', matricula: '20241020', gender: 'FEMALE',
    label: 'APROVADO - Seguro em análise (seguro exigido)', status: InternshipStatus.APPROVED,
    startDate: '2027-01-11', endDate: '2027-07-11', approvedAt: '2026-11-27',
    documents: [[DocumentType.SIGNED_CONTRACT, APPROVED_DOC], [DocumentType.LIFE_INSURANCE, PENDING_DOC]],
    data: { insuranceRequired: true },
  },
  {
    email: 'henrique.dias@estudante.iff.edu.br', name: 'Henrique Dias Campos', matricula: '20241021', gender: 'MALE',
    label: 'APROVADO - Documentos em análise (seguro exigido)', status: InternshipStatus.APPROVED,
    startDate: '2027-01-18', endDate: '2027-07-18', approvedAt: '2026-11-28',
    documents: [[DocumentType.SIGNED_CONTRACT, PENDING_DOC], [DocumentType.LIFE_INSURANCE, PENDING_DOC]],
    data: { insuranceRequired: true },
  },
  {
    email: 'igor.mendes@estudante.iff.edu.br', name: 'Igor Mendes Farias', matricula: '20241022', gender: 'MALE',
    label: 'EM ANDAMENTO - Relatório em análise', status: InternshipStatus.IN_PROGRESS,
    startDate: '2026-05-04', endDate: '2027-05-03', approvedAt: '2026-04-20',
    documents: [[DocumentType.SIGNED_CONTRACT, APPROVED_DOC], [DocumentType.PERIODIC_REPORT, PENDING_DOC]],
  },
  {
    email: 'julia.castro@estudante.iff.edu.br', name: 'Júlia Castro Ribeiro', matricula: '20241023', gender: 'FEMALE',
    label: 'EM ANDAMENTO - Aguardando Termo Aditivo', status: InternshipStatus.IN_PROGRESS,
    startDate: '2026-01-12', endDate: '2027-01-11', approvedAt: '2025-12-22',
    documents: [[DocumentType.SIGNED_CONTRACT, APPROVED_DOC], [DocumentType.PERIODIC_REPORT, APPROVED_DOC]],
    data: {
      internshipExtensionApproved: true,
      internshipExtensionRequestedAt: new Date('2026-11-16'),
      internshipExtensionHandledAt: new Date('2026-11-27'),
      internshipExtensionReason: 'Projeto em andamento; a empresa quer manter a estagiária por mais 6 meses.',
      internshipExtensionStartDate: new Date('2027-01-12'),
      internshipExtensionEndDate: new Date('2027-07-11'),
    },
  },
  {
    email: 'kevin.araujo@estudante.iff.edu.br', name: 'Kevin Araújo Matos', matricula: '20241024', gender: 'MALE',
    label: 'EM ANDAMENTO - Termo Aditivo em análise', status: InternshipStatus.IN_PROGRESS,
    startDate: '2026-01-12', endDate: '2027-01-11', approvedAt: '2025-12-22',
    documents: [
      [DocumentType.SIGNED_CONTRACT, APPROVED_DOC],
      [DocumentType.PERIODIC_REPORT, APPROVED_DOC],
      [DocumentType.EXTENSION_TERM, PENDING_DOC],
    ],
    data: {
      internshipExtensionApproved: true,
      internshipExtensionRequestedAt: new Date('2026-11-10'),
      internshipExtensionHandledAt: new Date('2026-11-20'),
      internshipExtensionReason: 'Bom desempenho; prorrogação por mais 6 meses.',
      internshipExtensionStartDate: new Date('2027-01-12'),
      internshipExtensionEndDate: new Date('2027-07-11'),
    },
  },
  {
    email: 'leticia.moreira@estudante.iff.edu.br', name: 'Letícia Moreira Prado', matricula: '20241025', gender: 'FEMALE',
    label: 'EM ANDAMENTO - Prorrogação efetivada', status: InternshipStatus.IN_PROGRESS,
    startDate: '2025-12-08', endDate: '2027-06-07', approvedAt: '2025-11-24',
    documents: [
      [DocumentType.SIGNED_CONTRACT, APPROVED_DOC],
      [DocumentType.PERIODIC_REPORT, APPROVED_DOC],
      [DocumentType.EXTENSION_TERM, APPROVED_DOC],
    ],
    data: {
      internshipExtensionApproved: true,
      internshipExtensionRequestedAt: new Date('2026-10-20'),
      internshipExtensionHandledAt: new Date('2026-10-27'),
      internshipExtensionReason: 'Projeto estendido pela empresa.',
      internshipExtensionStartDate: new Date('2026-12-08'),
      internshipExtensionEndDate: new Date('2027-06-07'),
    },
  },
  {
    email: 'marcos.rocha@estudante.iff.edu.br', name: 'Marcos Vinícius Rocha', matricula: '20241026', gender: 'MALE',
    label: 'FINALIZADO - Aguardando Parecer Avaliativo', status: InternshipStatus.FINISHED,
    startDate: '2026-04-06', endDate: '2026-10-06', approvedAt: '2026-03-23',
    documents: [[DocumentType.SIGNED_CONTRACT, APPROVED_DOC], [DocumentType.TRE, APPROVED_DOC], [DocumentType.RFE, APPROVED_DOC]],
  },
  {
    email: 'natalia.freire@estudante.iff.edu.br', name: 'Natália Freire Gomes', matricula: '20241027', gender: 'FEMALE',
    label: 'FINALIZADO - Parecer Avaliativo em análise', status: InternshipStatus.FINISHED,
    startDate: '2026-04-06', endDate: '2026-10-06', approvedAt: '2026-03-23',
    documents: [
      [DocumentType.SIGNED_CONTRACT, APPROVED_DOC],
      [DocumentType.TRE, APPROVED_DOC],
      [DocumentType.RFE, APPROVED_DOC],
      [DocumentType.PARECER_AVALIATIVO, PENDING_DOC],
    ],
  },
  {
    email: 'otavio.prates@estudante.iff.edu.br', name: 'Otávio Prates Lima', matricula: '20241028', gender: 'MALE',
    label: 'FINALIZADO - Documentos finais em análise', status: InternshipStatus.FINISHED,
    startDate: '2026-05-04', endDate: '2026-11-04', approvedAt: '2026-04-20',
    documents: [
      [DocumentType.SIGNED_CONTRACT, APPROVED_DOC],
      [DocumentType.TRE, PENDING_DOC],
      [DocumentType.RFE, PENDING_DOC],
      [DocumentType.PARECER_AVALIATIVO, PENDING_DOC],
    ],
  },
  {
    email: 'paula.siqueira@estudante.iff.edu.br', name: 'Paula Siqueira Nunes', matricula: '20241029', gender: 'FEMALE',
    label: 'FINALIZADO - Aguardando Declaração Final', status: InternshipStatus.FINISHED,
    startDate: '2026-03-02', endDate: '2026-09-02', approvedAt: '2026-02-16',
    documents: [
      [DocumentType.SIGNED_CONTRACT, APPROVED_DOC],
      [DocumentType.TRE, APPROVED_DOC],
      [DocumentType.RFE, APPROVED_DOC],
      [DocumentType.PARECER_AVALIATIVO, APPROVED_DOC],
    ],
  },
  {
    email: 'renan.batista@estudante.iff.edu.br', name: 'Renan Batista Costa', matricula: '20241030', gender: 'MALE',
    label: 'FINALIZADO (encerramento antecipado) - Aguardando Termo de Cancelamento', status: InternshipStatus.FINISHED,
    startDate: '2026-03-02', endDate: '2027-03-01', approvedAt: '2026-02-16',
    documents: [
      [DocumentType.SIGNED_CONTRACT, APPROVED_DOC],
      [DocumentType.PERIODIC_REPORT, APPROVED_DOC],
      [DocumentType.TRE, APPROVED_DOC],
      [DocumentType.RFE, APPROVED_DOC],
      [DocumentType.PARECER_AVALIATIVO, APPROVED_DOC],
    ],
    data: {
      earlyTerminationApproved: true,
      earlyTerminationRequestedAt: new Date('2026-10-15'),
      earlyTerminationHandledAt: new Date('2026-10-20'),
      earlyTerminationReason: 'O estudante foi efetivado em outra empresa.',
    },
  },
];

// Seguro informado pela Agência na aprovação (dados fictícios)
function insuranceData(startDate: string, endDate: string) {
  return {
    insuranceCompany: 'Segura Mais Seguros S.A.',
    insuranceCompanyCnpj: '61198164000160',
    insurancePolicyNumber: 'AP-2026-004512',
    insuranceStartDate: new Date(startDate),
    insuranceEndDate: new Date(endDate),
  };
}

async function main() {
  console.log('🌱 Iniciando o seed...');

  const adminSeedEmail = process.env.ADMIN_SEED_EMAIL?.trim();
  const adminSeedPassword = process.env.ADMIN_SEED_PASSWORD;

  if (!adminSeedEmail || !adminSeedPassword) {
    throw new Error('Defina ADMIN_SEED_EMAIL e ADMIN_SEED_PASSWORD no ambiente para executar o seed.');
  }

  const autoCancelNote = 'Cancelado automaticamente apos 7 dias em recusado sem correcoes.';
  const autoCloseNote = 'Fechada automaticamente apos 7 dias em rejeitada sem correcoes.';

  // Limpar dados existentes
  await prisma.notification.deleteMany({});
  await prisma.document.deleteMany({});
  await prisma.internship.deleteMany({});
  await prisma.jobVacancy.deleteMany({});
  await prisma.student.deleteMany({});
  await prisma.company.deleteMany({});
  await prisma.user.deleteMany({});

  console.log('🗑️  Dados anteriores removidos');

  const defaultPassword = await bcrypt.hash('123456', 10);
  const adminPassword = await bcrypt.hash(adminSeedPassword, 10);

  // 1. Admin
  const adminUser = await prisma.user.create({
    data: {
      email: adminSeedEmail,
      password: adminPassword,
      role: Role.ADMIN,
    },
  });
  console.log('👨‍💼 Admin criado:', adminUser.email);

  // 2. Estudante com estágio EM ANÁLISE
  const student1 = await prisma.user.create({
    data: {
      email: 'joao.silva@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'João Silva dos Santos',
          matricula: '20241001',
        },
      },
    },
  });

  // 3. Estudante com estágio APROVADO
  const student2 = await prisma.user.create({
    data: {
      email: 'maria.oliveira@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'Maria Oliveira Costa',
          matricula: '20241002',
        },
      },
    },
  });

  // 4. Estudante com estágio EM ANDAMENTO
  const student3 = await prisma.user.create({
    data: {
      email: 'pedro.santos@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'Pedro Santos Almeida',
          matricula: '20241003',
        },
      },
    },
  });

  // 5. Estudante com estágio FINALIZADO
  const student4 = await prisma.user.create({
    data: {
      email: 'ana.costa@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'Ana Costa Ferreira',
          matricula: '20241004',
        },
      },
    },
  });

  // 6. Estudante com estágio RECUSADO
  const student5 = await prisma.user.create({
    data: {
      email: 'lucas.lima@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'Lucas Lima Rodrigues',
          matricula: '20241005',
        },
      },
    },
  });

  // 7. Estudante com estágio EM ANÁLISE
  const student6 = await prisma.user.create({
    data: {
      email: 'carla.mendes@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'Carla Mendes Souza',
          matricula: '20241006',
        },
      },
    },
  });

  // 8. Estudante com estágio RECÉM FINALIZADO (para testar documentos finais)
  const student7 = await prisma.user.create({

    data: {
      email: 'bruno.oliveira@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'Bruno Oliveira Nascimento',
          matricula: '20241007',
        },
      },
    },
  });

  // 9. Estudante com estágio REJEITADO (aguardando correção)
  const student8 = await prisma.user.create({
    data: {
      email: 'rafaela.lima@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'Rafaela Lima Barbosa',
          matricula: '20241008',
        },
      },
    },
  });

  // 10. Estudante com estágio EM ANÁLISE e documento em análise
  const student9 = await prisma.user.create({
    data: {
      email: 'gabriel.ferreira@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'Gabriel Ferreira Nunes',
          matricula: '20241009',
        },
      },
    },
  });

  // 11. Estudante com estágio EM ANDAMENTO com extensão solicitada
  const student10 = await prisma.user.create({
    data: {
      email: 'isabela.santos@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'Isabela Santos Gomes',
          matricula: '20241010',
        },
      },
    },
  });

  // 12. Estudante com estágio APROVADO via agente integrador
  const student11 = await prisma.user.create({
    data: {
      email: 'matheus.cardoso@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'Matheus Cardoso Pinto',
          matricula: '20241011',
        },
      },
    },
  });

  // 13. Estudante com estágio EM ANDAMENTO com rescisão antecipada solicitada
  const student12 = await prisma.user.create({
    data: {
      email: 'larissa.monteiro@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'Larissa Monteiro Dias',
          matricula: '20241012',
        },
      },
    },
  });

  // 14. Estudante com estágio DIRETO APROVADO, aguardando TCE/PAE assinados (gera o TCE oficial)
  const student13 = await prisma.user.create({
    data: {
      email: 'fernanda.rocha@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'Fernanda Rocha Lima',
          matricula: '20241013',
        },
      },
    },
  });

  // 15 e 16. Estudantes SEM estágio (para mostrar "Solicitar Novo Estágio")
  await prisma.user.create({
    data: {
      email: 'rafael.souza@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'Rafael Souza Martins',
          matricula: '20241014',
        },
      },
    },
  });

  await prisma.user.create({
    data: {
      email: 'camila.duarte@estudante.iff.edu.br',
      password: defaultPassword,
      role: Role.STUDENT,
      studentProfile: {
        create: {
          name: 'Camila Duarte Freitas',
          matricula: '20241015',
        },
      },
    },
  });

  console.log('🎓 Estudantes criados');

  // Empresas
  const company1 = await prisma.user.create({
    data: {
      email: 'rh@techcorp.com.br',
      password: defaultPassword,
      role: Role.COMPANY,
      companyProfile: {
        create: {
          name: 'TechCorp Soluções Ltda',
          cnpj: '12.345.678/0001-90',
          location: 'Campos dos Goytacazes, RJ',
          description: 'Empresa de tecnologia especializada em desenvolvimento de software.',
        },
      },
    },
    include: { companyProfile: true },
  });

  const company2 = await prisma.user.create({
    data: {
      email: 'contato@agrosul.com.br',
      password: defaultPassword,
      role: Role.COMPANY,
      companyProfile: {
        create: {
          name: 'AgroSul Tecnologia Agrícola',
          cnpj: '98.765.432/0001-10',
          location: 'Itaperuna, RJ',
          description: 'Soluções digitais para o agronegócio e gestão de produção.',
        },
      },
    },
    include: { companyProfile: true },
  });

  const company3 = await prisma.user.create({
    data: {
      email: 'recrutamento@medicore.com.br',
      password: defaultPassword,
      role: Role.COMPANY,
      companyProfile: {
        create: {
          name: 'MediCore Sistemas de Saude',
          cnpj: '45.123.987/0001-55',
          location: 'Niteroi, RJ',
          description: 'Plataformas para gestao hospitalar e prontuarios eletrônicos.',
        },
      },
    },
    include: { companyProfile: true },
  });

  const company4 = await prisma.user.create({
    data: {
      email: 'jobs@brisklog.com.br',
      password: defaultPassword,
      role: Role.COMPANY,
      companyProfile: {
        create: {
          name: 'BriskLog Logistica Inteligente',
          cnpj: '27.654.321/0001-88',
          location: 'Rio de Janeiro, RJ',
          description: 'Operacao logística com foco em automacao e dados.',
        },
      },
    },
    include: { companyProfile: true },
  });

  console.log('🏢 Empresas criadas:', company1.email, company2.email, company3.email, company4.email);

  if (company1.companyProfile && company2.companyProfile && company3.companyProfile && company4.companyProfile) {
    await prisma.jobVacancy.createMany({
      data: [
        // --- Vagas adicionais ---
        {
          title: 'Desenvolvedor Full Stack Júnior',
          description: 'Vaga efetiva para recém-formado atuar no desenvolvimento de sistemas internos.',
          type: VacancyType.JOB,
          status: VacancyStatus.APPROVED,
          companyId: company1.companyProfile.id,
          remuneration: 2500,
          workload: 40,
          benefits: 'Plano de saúde, VR, VT',
          contactInfo: 'rh@techcorp.com.br',
          eligibleCourses: [Course.BSI],
          modality: VacancyModality.HIBRIDO,
          responsibilities: 'Desenvolver e manter sistemas web full stack, participar de code reviews.',
          softSkills: 'Proatividade, organização, comunicação',
          technicalSkills: 'React, Node.js, PostgreSQL, Docker',
        },
        {
          title: 'Estágio em Engenharia de Automação',
          description: 'Apoio à equipe de automação industrial no desenvolvimento de CLP e IHM.',
          type: VacancyType.INTERNSHIP,
          status: VacancyStatus.APPROVED,
          companyId: company2.companyProfile.id,
          remuneration: 900,
          workload: 25,
          benefits: 'Auxílio alimentação e transporte',
          contactInfo: 'contato@agrosul.com.br',
          eligibleCourses: [Course.TEC_AUTOMACAO_SUBSEQUENTE, Course.ENG_MECANICA],
          minPeriod: 3,
          modality: VacancyModality.PRESENCIAL,
          responsibilities: 'Programar CLPs, documentar circuitos e apoiar instalações.',
          softSkills: 'Atenção a detalhes, trabalho em equipe',
          technicalSkills: 'CLP, Ladder, AutoCAD Elétrico',
        },
        {
          title: 'Analista de Sistemas Pleno',
          description: 'Posição efetiva para atuar em projetos de prontuário eletrônico.',
          type: VacancyType.JOB,
          status: VacancyStatus.PENDING_APPROVAL,
          companyId: company3.companyProfile.id,
          remuneration: 4200,
          workload: 40,
          benefits: 'Plano de saúde, odontológico, PLR',
          contactInfo: 'recrutamento@medicore.com.br',
          eligibleCourses: [Course.BSI],
          modality: VacancyModality.HIBRIDO,
          responsibilities: 'Levantar requisitos, modelar sistemas e homologar entregas.',
          softSkills: 'Análise crítica, comunicação com stakeholders',
          technicalSkills: 'UML, SQL, HL7 FHIR, Scrum',
        },
        {
          title: 'Estágio em Química Analítica',
          description: 'Apoio em análises laboratoriais de controle de qualidade agrícola.',
          type: VacancyType.INTERNSHIP,
          status: VacancyStatus.APPROVED,
          companyId: company2.companyProfile.id,
          remuneration: 820,
          workload: 20,
          benefits: 'Auxílio alimentação',
          contactInfo: 'contato@agrosul.com.br',
          eligibleCourses: [Course.LIC_QUIMICA, Course.TEC_QUIMICA_INTEGRADO, Course.TEC_QUIMICA_CONCOMITANTE],
          minPeriod: 2,
          modality: VacancyModality.PRESENCIAL,
          responsibilities: 'Realizar análises físico-químicas, laudos e controle de amostras.',
          softSkills: 'Organização, responsabilidade',
          technicalSkills: 'Cromatografia, espectrofotometria, BPL',
        },
        {
          title: 'Estágio em Administração e Logística',
          description: 'Suporte ao setor administrativo e controle de estoque.',
          type: VacancyType.INTERNSHIP,
          status: VacancyStatus.CLOSED_BY_COMPANY,
          companyId: company4.companyProfile.id,
          remuneration: 700,
          workload: 20,
          benefits: 'VT',
          contactInfo: 'jobs@brisklog.com.br',
          eligibleCourses: [Course.TEC_ADM_INTEGRADO],
          minPeriod: 1,
          modality: VacancyModality.PRESENCIAL,
          responsibilities: 'Auxiliar no controle de estoque, emissão de notas e rotinas administrativas.',
          softSkills: 'Organização, discrição',
          technicalSkills: 'Excel, ERP básico, rotinas administrativas',
          closureReason: 'Vaga preenchida antes do prazo previsto.',
        },
        {
          title: 'Técnico em Eletroeletrônica',
          description: 'Vaga efetiva para manutenção elétrica e eletrônica de equipamentos industriais.',
          type: VacancyType.JOB,
          status: VacancyStatus.APPROVED,
          companyId: company4.companyProfile.id,
          remuneration: 3100,
          workload: 44,
          benefits: 'Plano de saúde, VR, seguro de vida',
          contactInfo: 'jobs@brisklog.com.br',
          eligibleCourses: [Course.TEC_ELETRO_INTEGRADO, Course.TEC_ELETRO_CONCOMITANTE],
          modality: VacancyModality.PRESENCIAL,
          responsibilities: 'Manutenção preventiva e corretiva, laudos técnicos, suporte à produção.',
          softSkills: 'Responsabilidade, segurança no trabalho',
          technicalSkills: 'NR10, multímetro, inversores de frequência',
        },
        {
          title: 'Estagio em Front-end React',
          description: 'Atue no desenvolvimento de interfaces web modernas e acessiveis.',
          type: VacancyType.INTERNSHIP,
          status: VacancyStatus.APPROVED,
          companyId: company1.companyProfile.id,
          remuneration: 900,
          workload: 20,
          benefits: 'Auxilio transporte e refeicao',
          contactInfo: 'rh@techcorp.com.br',
          eligibleCourses: [Course.BSI],
          minPeriod: 3,
          modality: VacancyModality.REMOTO,
          responsibilities: 'Criar componentes, revisar UI e colaborar com design.',
          softSkills: 'Comunicacao, trabalho em equipe',
          technicalSkills: 'React, TypeScript, CSS',
        },
        {
          title: 'Estagio em Suporte de Sistemas',
          description: 'Apoio ao time interno na manutencao de sistemas corporativos.',
          type: VacancyType.INTERNSHIP,
          status: VacancyStatus.PENDING_APPROVAL,
          companyId: company1.companyProfile.id,
          remuneration: 700,
          workload: 20,
          benefits: 'Vale transporte',
          contactInfo: 'rh@techcorp.com.br',
          eligibleCourses: [Course.TEC_INFO_INTEGRADO],
          minPeriod: 2,
          modality: VacancyModality.PRESENCIAL,
          responsibilities: 'Atender chamados, documentar e apoiar melhorias.',
          softSkills: 'Organizacao, empatia',
          technicalSkills: 'Windows, suporte usuario, redes basicas',
        },
        {
          title: 'Estagio em Dados Agricolas',
          description: 'Apoio em analises e dashboards para producao agricola.',
          type: VacancyType.INTERNSHIP,
          status: VacancyStatus.REJECTED,
          companyId: company2.companyProfile.id,
          remuneration: 850,
          workload: 25,
          benefits: 'Auxilio alimentacao',
          contactInfo: 'contato@agrosul.com.br',
          eligibleCourses: [Course.BSI, Course.ENG_MECANICA],
          minPeriod: 4,
          modality: VacancyModality.HIBRIDO,
          responsibilities: 'Gerar relatorios, validar dados e apoiar squads.',
          softSkills: 'Pensamento analitico, colaboracao',
          technicalSkills: 'SQL, Power BI, Excel',
          rejectionReason: 'Descricao incompleta e carga horaria acima do permitido.',
        },
        {
          title: 'Estagio em QA e Testes',
          description: 'Execucao de testes manuais e apoio em automacao basica.',
          type: VacancyType.INTERNSHIP,
          status: VacancyStatus.APPROVED,
          companyId: company2.companyProfile.id,
          remuneration: 780,
          workload: 20,
          benefits: 'Auxilio transporte',
          contactInfo: 'contato@agrosul.com.br',
          eligibleCourses: [Course.TEC_INFO_INTEGRADO],
          minPeriod: 2,
          modality: VacancyModality.REMOTO,
          responsibilities: 'Registrar bugs, executar roteiros e validar releases.',
          softSkills: 'Atencao a detalhes, comunicacao',
          technicalSkills: 'Testes manuais, Jira, Git basico',
        },
        {
          title: 'Estagio em Suporte Hospitalar',
          description: 'Apoio na operacao de sistemas hospitalares.',
          type: VacancyType.INTERNSHIP,
          status: VacancyStatus.CLOSED_BY_COMPANY,
          companyId: company3.companyProfile.id,
          remuneration: 820,
          workload: 20,
          benefits: 'Auxilio alimentacao',
          contactInfo: 'recrutamento@medicore.com.br',
          eligibleCourses: [Course.TEC_INFO_INTEGRADO, Course.BSI],
          minPeriod: 2,
          modality: VacancyModality.PRESENCIAL,
          responsibilities: 'Suporte ao usuario e treinamento basico.',
          softSkills: 'Paciencia, resolucao de problemas',
          technicalSkills: 'Windows, suporte usuario, redes',
          closureReason: 'Vaga preenchida internamente.',
        },
        {
          title: 'Estagio em Desenvolvimento Backend',
          description: 'Apoio na construcao de APIs e integracoes.',
          type: VacancyType.INTERNSHIP,
          status: VacancyStatus.PENDING_APPROVAL,
          companyId: company3.companyProfile.id,
          remuneration: 1000,
          workload: 30,
          benefits: 'Auxilio transporte',
          contactInfo: 'recrutamento@medicore.com.br',
          eligibleCourses: [Course.BSI],
          minPeriod: 5,
          modality: VacancyModality.HIBRIDO,
          responsibilities: 'Implementar endpoints e testes basicos.',
          softSkills: 'Proatividade, colaboracao',
          technicalSkills: 'Node.js, TypeScript, SQL',
        },
        {
          title: 'Estagio em Operacoes de Logistica',
          description: 'Apoio na analise de rotas e indicadores.',
          type: VacancyType.INTERNSHIP,
          status: VacancyStatus.CLOSED_BY_ADMIN,
          companyId: company4.companyProfile.id,
          remuneration: 750,
          workload: 20,
          benefits: 'Auxilio transporte',
          contactInfo: 'jobs@brisklog.com.br',
          eligibleCourses: [Course.ENG_MECANICA, Course.BSI],
          minPeriod: 3,
          modality: VacancyModality.PRESENCIAL,
          responsibilities: 'Acompanhar indicadores e sugerir melhorias.',
          softSkills: 'Organizacao, comunicacao',
          technicalSkills: 'Excel, Power BI basico',
          closureReason: autoCloseNote,
        },
        {
          title: 'Estagio em Automacao e Dados',
          description: 'Apoio em scripts e automacoes internas.',
          type: VacancyType.INTERNSHIP,
          status: VacancyStatus.APPROVED,
          companyId: company4.companyProfile.id,
          remuneration: 950,
          workload: 25,
          benefits: 'Auxilio refeicao',
          contactInfo: 'jobs@brisklog.com.br',
          eligibleCourses: [Course.BSI, Course.TEC_INFO_INTEGRADO],
          minPeriod: 4,
          modality: VacancyModality.REMOTO,
          responsibilities: 'Criar automacoes e documentar processos.',
          softSkills: 'Foco em resultados, autonomia',
          technicalSkills: 'Python, Git, APIs',
        },
        {
          title: 'Estágio em Análise de Dados Logísticos',
          description: 'Apoio na análise de dados de entregas e estoque.',
          type: VacancyType.INTERNSHIP,
          status: VacancyStatus.PENDING_APPROVAL,
          companyId: company4.companyProfile.id,
          remuneration: 900,
          workload: 20,
          benefits: 'Auxílio transporte',
          contactInfo: 'jobs@brisklog.com.br',
          eligibleCourses: [Course.BSI],
          minPeriod: 3,
          modality: VacancyModality.HIBRIDO,
          responsibilities: 'Montar relatórios e painéis de indicadores.',
          softSkills: 'Organização, curiosidade',
          technicalSkills: 'SQL, Excel, Power BI',
        },
        {
          title: 'Estágio em Suporte de TI',
          description: 'Atendimento a usuários internos.',
          type: VacancyType.INTERNSHIP,
          status: VacancyStatus.REJECTED,
          companyId: company4.companyProfile.id,
          remuneration: 500,
          workload: 35,
          contactInfo: 'jobs@brisklog.com.br',
          eligibleCourses: [Course.TEC_INFO_INTEGRADO],
          modality: VacancyModality.PRESENCIAL,
          responsibilities: 'Atender chamados e configurar equipamentos.',
          softSkills: 'Paciência, comunicação',
          technicalSkills: 'Windows, redes básicas',
          rejectionReason: 'A carga horária de 35h semanais passa do limite de 30h da Lei 11.788/2008. Corrija e reenvie.',
        },
      ],
    });
  }

  // Buscar perfis
  const profiles = await Promise.all([
    prisma.student.findUnique({ where: { userId: student1.id } }),
    prisma.student.findUnique({ where: { userId: student2.id } }),
    prisma.student.findUnique({ where: { userId: student3.id } }),
    prisma.student.findUnique({ where: { userId: student4.id } }),
    prisma.student.findUnique({ where: { userId: student5.id } }),
    prisma.student.findUnique({ where: { userId: student6.id } }),
    prisma.student.findUnique({ where: { userId: student7.id } }),
  ]);

  const profiles2 = await Promise.all([
    prisma.student.findUnique({ where: { userId: student8.id } }),
    prisma.student.findUnique({ where: { userId: student9.id } }),
    prisma.student.findUnique({ where: { userId: student10.id } }),
    prisma.student.findUnique({ where: { userId: student11.id } }),
    prisma.student.findUnique({ where: { userId: student12.id } }),
    prisma.student.findUnique({ where: { userId: student13.id } }),
  ]);

  const [profile1, profile2, profile3, profile4, profile5, profile6, profile7] = profiles;
  const [profile8, profile9, profile10, profile11, profile12, profile13] = profiles2;

  // Estágio 1: EM ANÁLISE (João)
  if (profile1) {
    const internship = await prisma.internship.create({
      data: {
        studentId: profile1.id,
        status: 'IN_ANALYSIS',
        type: 'DIRECT',
        studentGender: 'MALE',
        studentAddressStreet: 'Rua das Flores',
        studentAddressNumber: '123',
        studentAddressDistrict: 'Centro',
        studentAddressCityState: 'Campos dos Goytacazes/RJ',
        studentAddressCep: '28035-310',
        studentPhone: '(22) 99999-1234',
        studentCpf: '12345678901',
        studentCourse: 'BSI',
        studentCoursePeriod: '6º período',
        studentSchoolYear: '2024',
        companyName: 'DevSolutions Informática Ltda',
        companyCnpj: '11222333000144',
        companyRepresentativeName: 'Ana Paula Santos',
        companyRepresentativeRole: 'Gerente de RH',
        companyAddressStreet: 'Av. Pelinca',
        companyAddressNumber: '789',
        companyAddressDistrict: 'Pelinca',
        companyAddressCityState: 'Campos dos Goytacazes/RJ',
        companyAddressCep: '28035-200',
        companyEmail: 'rh@devsolutions.com.br',
        companyPhone: '(22) 3333-5678',
        modality: 'PRESENCIAL',
        startDate: new Date('2026-12-14'),
        endDate: new Date('2027-08-14'),
        weeklyHours: 20,
        dailyHours: '14:00 às 18:00',
        monthlyGrant: 800.0,
        transportationGrant: 150.0,
        advisorProfessorName: 'Prof. Dr. Carlos Eduardo Silva',
        advisorProfessorId: 'SIAPE123456',
        supervisorName: 'Roberto Ferreira',
        supervisorRole: 'Supervisor Técnico',
        internshipSector: 'Desenvolvimento de Software',
        technicalActivities: 'Desenvolvimento de aplicações web, manutenção de sistemas.',
        insuranceRequired: false,
      },
    });
  }

  // Estágio 2: APROVADO (Maria)
  if (profile2) {
    const internship = await prisma.internship.create({
      data: {
        studentId: profile2.id,
        status: 'APPROVED',
        type: 'INTEGRATOR',
        studentGender: 'FEMALE',
        studentAddressStreet: 'Rua São José',
        studentAddressNumber: '456',
        studentAddressDistrict: 'Guarus',
        studentAddressCityState: 'Campos dos Goytacazes/RJ',
        studentAddressCep: '28060-090',
        studentPhone: '(22) 98888-5678',
        studentCpf: '98765432109',
        studentCourse: 'TEC_INFO_INTEGRADO',
        studentCoursePeriod: '3º ano',
        studentSchoolYear: '2024',
        companyName: 'TechInova Sistemas',
        companyCnpj: '22333444000155',
        companyRepresentativeName: 'João Carlos Mendes',
        companyRepresentativeRole: 'Coordenador de Projetos',
        companyAddressStreet: 'Rua Voluntários da Pátria',
        companyAddressNumber: '321',
        companyAddressDistrict: 'Centro',
        companyAddressCityState: 'Campos dos Goytacazes/RJ',
        companyAddressCep: '28035-042',
        companyEmail: 'projetos@techinova.com.br',
        companyPhone: '(22) 2727-9999',
        modality: 'REMOTO',
        startDate: new Date('2026-12-07'),
        endDate: new Date('2027-12-06'),
        weeklyHours: 25,
        dailyHours: '08:00 às 13:00',
        monthlyGrant: 950.0,
        transportationGrant: 0.0,
        advisorProfessorName: 'Prof. Msc. Fernanda Costa',
        advisorProfessorId: 'SIAPE654321',
        supervisorName: 'Marcos Antônio Lima',
        supervisorRole: 'Analista Sênior',
        internshipSector: 'Suporte Técnico',
        technicalActivities: 'Suporte técnico aos usuários, configuração de equipamentos.',
        insuranceRequired: false,
      },
    });

    // Copiar PDF de exemplo para o documento
    const tcePdfPath = await generateTcePdf(internship.id, 'TCE');

    await prisma.document.create({
      data: { type: 'TCE', status: 'APPROVED', internshipId: internship.id, fileUrl: tcePdfPath },
    });
  }

  // Estágio 3: EM ANDAMENTO (Pedro)
  if (profile3) {
    const internship = await prisma.internship.create({
      data: {
        studentId: profile3.id,
        status: 'IN_PROGRESS',
        type: 'DIRECT',
        studentGender: 'MALE',
        studentAddressStreet: 'Av. Alberto Torres',
        studentAddressNumber: '789',
        studentAddressDistrict: 'Centro',
        studentAddressCityState: 'Campos dos Goytacazes/RJ',
        studentAddressCep: '28035-580',
        studentPhone: '(22) 97777-4321',
        studentCpf: '45678912300',
        studentCourse: 'BSI',
        studentCoursePeriod: '7º período',
        studentSchoolYear: '2024',
        companyName: 'CodeLab Tecnologia',
        companyCnpj: '33444555000166',
        companyRepresentativeName: 'Beatriz Rocha',
        companyRepresentativeRole: 'CTO',
        companyAddressStreet: 'Rua Treze de Maio',
        companyAddressNumber: '555',
        companyAddressDistrict: 'Centro',
        companyAddressCityState: 'Campos dos Goytacazes/RJ',
        companyAddressCep: '28010-410',
        companyEmail: 'rh@codelab.tech',
        companyPhone: '(22) 2525-8888',
        modality: 'PRESENCIAL',
        startDate: new Date('2026-06-15'),
        endDate: new Date('2027-06-14'),
        weeklyHours: 30,
        dailyHours: '08:00 às 14:00',
        monthlyGrant: 1200.0,
        transportationGrant: 200.0,
        advisorProfessorName: 'Prof. Dr. Fernando Alves',
        advisorProfessorId: 'SIAPE789123',
        supervisorName: 'Juliana Martins',
        supervisorRole: 'Tech Lead',
        internshipSector: 'Desenvolvimento Backend',
        technicalActivities: 'Desenvolvimento de APIs REST, integração com bancos de dados.',
        insuranceRequired: false,
        ...insuranceData('2026-06-15', '2027-06-14'),
        approvedAt: new Date('2026-06-01'),
      },
    });

    // Copiar PDF de exemplo para o documento
    const contractPdfPath = await generateTcePdf(internship.id);

    await prisma.document.create({
      data: { type: 'SIGNED_CONTRACT', status: 'APPROVED', internshipId: internship.id, fileUrl: contractPdfPath },
    });
  }

  // Estágio 4: FINALIZADO (Ana)
  if (profile4) {
    const internship = await prisma.internship.create({
      data: {
        studentId: profile4.id,
        status: 'FINISHED',
        type: 'DIRECT',
        studentGender: 'FEMALE',
        studentAddressStreet: 'Rua Saldanha Marinho',
        studentAddressNumber: '222',
        studentAddressDistrict: 'Centro',
        studentAddressCityState: 'Campos dos Goytacazes/RJ',
        studentAddressCep: '28035-270',
        studentPhone: '(22) 96666-1111',
        studentCpf: '32165498700',
        studentCourse: 'LIC_QUIMICA',
        studentCoursePeriod: '8º período',
        studentSchoolYear: '2023',
        companyName: 'Laboratório QuímicaTech',
        companyCnpj: '44555666000177',
        companyRepresentativeName: 'Ricardo Oliveira',
        companyRepresentativeRole: 'Diretor Técnico',
        companyAddressStreet: 'Rua Dr. March',
        companyAddressNumber: '100',
        companyAddressDistrict: 'Parque Rosário',
        companyAddressCityState: 'Campos dos Goytacazes/RJ',
        companyAddressCep: '28022-260',
        companyEmail: 'rh@quimicatech.com.br',
        companyPhone: '(22) 3737-4444',
        modality: 'PRESENCIAL',
        startDate: new Date('2024-03-01'),
        endDate: new Date('2025-02-28'),
        weeklyHours: 20,
        dailyHours: '14:00 às 18:00',
        monthlyGrant: 750.0,
        transportationGrant: 120.0,
        advisorProfessorName: 'Prof. Dra. Luciana Campos',
        advisorProfessorId: 'SIAPE456789',
        supervisorName: 'Eduardo Mendes',
        supervisorRole: 'Químico Responsável',
        internshipSector: 'Análises Laboratoriais',
        technicalActivities: 'Realização de análises químicas, controle de qualidade.',
        insuranceRequired: false,
        ...insuranceData('2024-03-01', '2025-02-28'),
        approvedAt: new Date('2024-02-15'),
      },
    });

    // Copiar PDFs de exemplo para os documentos
    const contractPdfPath4 = await generateTcePdf(internship.id);
    const reportPdfPath4 = await copyOfficialTemplatePdf(internship.id, 'PERIODIC_REPORT');
    const trePdfPath = await copyOfficialTemplatePdf(internship.id, 'TRE');
    const rfePdfPath = await copyOfficialTemplatePdf(internship.id, 'RFE');
    const parecerPdfPath4 = await copyOfficialTemplatePdf(internship.id, 'PARECER_AVALIATIVO');
    const declarationPdfPath4 = await documentFile(internship.id, 'FINAL_DECLARATION');

    await prisma.document.createMany({
      data: [
        { type: 'SIGNED_CONTRACT', status: 'APPROVED', internshipId: internship.id, fileUrl: contractPdfPath4 },
        { type: 'PERIODIC_REPORT', status: 'APPROVED', internshipId: internship.id, fileUrl: reportPdfPath4 },
        { type: 'TRE', status: 'APPROVED', internshipId: internship.id, fileUrl: trePdfPath },
        { type: 'RFE', status: 'APPROVED', internshipId: internship.id, fileUrl: rfePdfPath },
        { type: 'PARECER_AVALIATIVO', status: 'APPROVED', internshipId: internship.id, fileUrl: parecerPdfPath4 },
        { type: 'FINAL_DECLARATION', status: 'APPROVED', internshipId: internship.id, fileUrl: declarationPdfPath4 },
      ],
    });
  }

  // Estágio 5: CANCELADO (Lucas)
  if (profile5) {
    await prisma.internship.create({
      data: {
        studentId: profile5.id,
        status: 'CANCELED',
        type: 'DIRECT',
        studentGender: 'MALE',
        studentAddressStreet: 'Rua Barão de Miracema',
        studentAddressNumber: '333',
        studentAddressDistrict: 'Centro',
        studentAddressCityState: 'Campos dos Goytacazes/RJ',
        studentAddressCep: '28035-020',
        studentPhone: '(22) 95555-2222',
        studentCpf: '11122233344',
        studentCourse: 'TEC_INFO_INTEGRADO',
        studentCoursePeriod: '2º ano',
        studentSchoolYear: '2024',
        companyName: 'WebDev Solutions',
        companyCnpj: '55666777000188',
        companyRepresentativeName: 'Patrícia Souza',
        companyRepresentativeRole: 'Gerente Operacional',
        companyAddressStreet: 'Av. Quinze de Novembro',
        companyAddressNumber: '777',
        companyAddressDistrict: 'Centro',
        companyAddressCityState: 'Campos dos Goytacazes/RJ',
        companyAddressCep: '28010-160',
        companyEmail: 'contato@webdev.com',
        companyPhone: '(22) 3232-7777',
        modality: 'PRESENCIAL',
        startDate: new Date('2024-08-01'),
        endDate: new Date('2025-02-01'),
        weeklyHours: 20,
        dailyHours: '14:00 às 18:00',
        monthlyGrant: 600.0,
        transportationGrant: 100.0,
        advisorProfessorName: 'Prof. Msc. Rafael Torres',
        advisorProfessorId: 'SIAPE321654',
        supervisorName: 'Camila Rodrigues',
        supervisorRole: 'Coordenadora de Projetos',
        internshipSector: 'Desenvolvimento Web',
        technicalActivities: 'Criação de sites institucionais.',
        insuranceRequired: false,
        rejectionReason: `Carga horaria semanal incompatível com o curso. O estágio requer 20 horas semanais, mas o curso permite apenas 15 horas.\n\n${autoCancelNote}`,
        rejectedAt: new Date('2024-08-10'),
      },
    });
  }

  // Estágio 6: EM ANÁLISE (Carla)
  if (profile6) {
    const internship = await prisma.internship.create({
      data: {
        studentId: profile6.id,
        status: 'IN_ANALYSIS',
        type: 'DIRECT',
        studentGender: 'FEMALE',
        studentAddressStreet: 'Rua Conselheiro Otaviano',
        studentAddressNumber: '888',
        studentAddressDistrict: 'Centro',
        studentAddressCityState: 'Campos dos Goytacazes/RJ',
        studentAddressCep: '28010-140',
        studentPhone: '(22) 94444-3333',
        studentCpf: '77788899900',
        studentCourse: 'BSI',
        studentCoursePeriod: '4º período',
        studentSchoolYear: '2024',
        companyName: 'Inovação Digital Ltda',
        companyCnpj: '66777888000199',
        companyRepresentativeName: 'Gustavo Pereira',
        companyRepresentativeRole: 'CEO',
        companyAddressStreet: 'Rua Coronel Ponciano',
        companyAddressNumber: '444',
        companyAddressDistrict: 'Centro',
        companyAddressCityState: 'Campos dos Goytacazes/RJ',
        companyAddressCep: '28010-300',
        companyEmail: 'rh@inovacaodigital.com.br',
        companyPhone: '(22) 2828-5555',
        modality: 'REMOTO',
        startDate: new Date('2027-01-04'),
        endDate: new Date('2027-07-04'),
        weeklyHours: 20,
        dailyHours: '09:00 às 13:00',
        monthlyGrant: 850.0,
        transportationGrant: 0.0,
        advisorProfessorName: 'Prof. Dr. Renato Silva',
        advisorProfessorId: 'SIAPE987654',
        supervisorName: 'Vanessa Almeida',
        supervisorRole: 'Product Manager',
        internshipSector: 'UX/UI Design',
        technicalActivities: 'Design de interfaces, prototipação, testes de usabilidade.',
        insuranceRequired: false,
      },
    });
  }

  // Estágio 7: RECÉM FINALIZADO - SEM DOCUMENTOS FINAIS (Bruno)
  if (profile7) {
    const internship = await prisma.internship.create({
      data: {
        studentId: profile7.id,
        status: 'FINISHED',
        type: 'DIRECT',
        studentGender: 'MALE',
        studentAddressStreet: 'Rua Silva Jardim',
        studentAddressNumber: '567',
        studentAddressDistrict: 'Centro',
        studentAddressCityState: 'Itaperuna/RJ',
        studentAddressCep: '28300-170',
        studentPhone: '(22) 98765-4321',
        studentCpf: '12398745600',
        studentCourse: 'BSI',
        studentCoursePeriod: '6º período',
        studentSchoolYear: '2025',
        companyName: 'SysTech Informática Ltda',
        companyCnpj: '77888999000100',
        companyRepresentativeName: 'Daniela Costa',
        companyRepresentativeRole: 'Gerente de RH',
        companyAddressStreet: 'Av. Cardoso Moreira',
        companyAddressNumber: '890',
        companyAddressDistrict: 'Centro',
        companyAddressCityState: 'Itaperuna/RJ',
        companyAddressCep: '28300-000',
        companyEmail: 'rh@systech.com.br',
        companyPhone: '(22) 3824-5555',
        modality: 'PRESENCIAL',
        startDate: new Date('2026-05-11'),
        endDate: new Date('2026-11-27'), // Finalizado há poucos dias
        weeklyHours: 25,
        dailyHours: '08:00 às 13:00',
        monthlyGrant: 1000.0,
        transportationGrant: 180.0,
        advisorProfessorName: 'Prof. Dra. Márcia Silva',
        advisorProfessorId: 'SIAPE111222',
        supervisorName: 'Roberto Santos',
        supervisorRole: 'Coordenador de TI',
        internshipSector: 'Infraestrutura e Redes',
        technicalActivities: 'Manutenção de servidores, configuração de redes, suporte técnico.',
        insuranceRequired: false,
        ...insuranceData('2026-05-11', '2026-11-27'),
        approvedAt: new Date('2026-04-28'),
      },
    });

    // Contrato aprovado, mas SEM TRE e RFE (para testar o fluxo de upload)
    const contractPdfPath7 = await generateTcePdf(internship.id);

    await prisma.document.create({
      data: { type: 'SIGNED_CONTRACT', status: 'APPROVED', internshipId: internship.id, fileUrl: contractPdfPath7 },
    });
  }
  // Estágio 8: REJEITADO aguardando correção (Rafaela)
  if (profile8) {
    await prisma.internship.create({
      data: {
        studentId: profile8.id,
        status: 'REJECTED',
        type: 'DIRECT',
        studentGender: 'FEMALE',
        studentAddressStreet: 'Rua Pinheiro Machado',
        studentAddressNumber: '91',
        studentAddressDistrict: 'Parque Leopoldina',
        studentAddressCityState: 'Campos dos Goytacazes/RJ',
        studentAddressCep: '28021-180',
        studentPhone: '(22) 98123-4567',
        studentCpf: '44455566677',
        studentCourse: 'TEC_INFO_INTEGRADO',
        studentCoursePeriod: '2º ano',
        studentSchoolYear: '2024',
        companyName: 'Nexus Soluções Web',
        companyCnpj: '88999000000111',
        companyRepresentativeName: 'Felipe Castro',
        companyRepresentativeRole: 'Gerente de TI',
        companyAddressStreet: 'Rua Visconde de Santa Cruz',
        companyAddressNumber: '200',
        companyAddressDistrict: 'Centro',
        companyAddressCityState: 'Campos dos Goytacazes/RJ',
        companyAddressCep: '28010-335',
        companyEmail: 'ti@nexusweb.com.br',
        companyPhone: '(22) 3311-2200',
        modality: 'PRESENCIAL',
        startDate: new Date('2027-01-11'),
        endDate: new Date('2027-07-11'),
        weeklyHours: 20,
        dailyHours: '13:00 às 17:00',
        monthlyGrant: 650.0,
        transportationGrant: 100.0,
        advisorProfessorName: 'Prof. Msc. Adriana Pires',
        advisorProfessorId: 'SIAPE222333',
        supervisorName: 'Roberta Andrade',
        supervisorRole: 'Analista de Sistemas',
        internshipSector: 'Desenvolvimento de Software',
        technicalActivities: 'Manutenção de sistemas web, apoio em implantações.',
        insuranceRequired: false,
        rejectionReason: 'O CNPJ informado está irregular na Receita Federal. Por favor, corrija e reenvie o formulário.',
        rejectedAt: new Date('2026-11-30'),
      },
    });
  }

  // Estágio 9: EM ANÁLISE com documento TCE em análise (Gabriel)
  if (profile9) {
    const internship9 = await prisma.internship.create({
      data: {
        studentId: profile9.id,
        status: 'IN_ANALYSIS',
        type: 'INTEGRATOR',
        studentGender: 'MALE',
        studentAddressStreet: 'Av. Sete de Setembro',
        studentAddressNumber: '310',
        studentAddressDistrict: 'Centro',
        studentAddressCityState: 'Itaperuna/RJ',
        studentAddressCep: '28300-005',
        studentPhone: '(22) 99321-6543',
        studentCpf: '55566677788',
        studentCourse: 'ENG_MECANICA',
        studentCoursePeriod: '5º período',
        studentSchoolYear: '2024',
        companyName: 'Mecatrônica Industrial S/A',
        companyCnpj: '99000111000122',
        companyRepresentativeName: 'Cláudio Braga',
        companyRepresentativeRole: 'Diretor de Operações',
        companyAddressStreet: 'Rod. BR-356',
        companyAddressNumber: 'Km 5',
        companyAddressDistrict: 'Distrito Industrial',
        companyAddressCityState: 'Itaperuna/RJ',
        companyAddressCep: '28305-000',
        companyEmail: 'rh@mecatronica.com.br',
        companyPhone: '(22) 3823-9900',
        modality: 'PRESENCIAL',
        startDate: new Date('2026-12-21'),
        endDate: new Date('2027-08-21'),
        weeklyHours: 25,
        dailyHours: '07:00 às 12:00',
        monthlyGrant: 920.0,
        transportationGrant: 160.0,
        advisorProfessorName: 'Prof. Dr. Hélio Mota',
        advisorProfessorId: 'SIAPE444555',
        supervisorName: 'Edinaldo Prado',
        supervisorRole: 'Engenheiro Mecânico',
        internshipSector: 'Manutenção Industrial',
        technicalActivities: 'Apoio na manutenção preventiva de máquinas, análise de falhas.',
        insuranceRequired: false,
      },
    });

    const tcePdfPath9 = await generateTcePdf(internship9.id, 'TCE');
    await prisma.document.create({
      data: { type: 'TCE', status: 'PENDING_ANALYSIS', internshipId: internship9.id, fileUrl: tcePdfPath9 },
    });
  }

  // Estágio 10: EM ANDAMENTO com extensão solicitada (Isabela)
  if (profile10) {
    const internship10 = await prisma.internship.create({
      data: {
        studentId: profile10.id,
        status: 'IN_PROGRESS',
        type: 'DIRECT',
        studentGender: 'FEMALE',
        studentAddressStreet: 'Rua Maestro Darke de Matos',
        studentAddressNumber: '55',
        studentAddressDistrict: 'Penha',
        studentAddressCityState: 'Campos dos Goytacazes/RJ',
        studentAddressCep: '28024-475',
        studentPhone: '(22) 97654-3210',
        studentCpf: '66677788899',
        studentCourse: 'LIC_QUIMICA',
        studentCoursePeriod: '6º período',
        studentSchoolYear: '2024',
        companyName: 'Petrochem Lubrificantes Ltda',
        companyCnpj: '11000222000133',
        companyRepresentativeName: 'Sandra Ramos',
        companyRepresentativeRole: 'Gerente de Qualidade',
        companyAddressStreet: 'Av. Governador Roberto Silveira',
        companyAddressNumber: '1500',
        companyAddressDistrict: 'Novo Horizonte',
        companyAddressCityState: 'Campos dos Goytacazes/RJ',
        companyAddressCep: '28040-060',
        companyEmail: 'qualidade@petrochem.com.br',
        companyPhone: '(22) 3364-7700',
        modality: 'PRESENCIAL',
        startDate: new Date('2026-01-05'),
        endDate: new Date('2027-01-04'),
        weeklyHours: 20,
        dailyHours: '08:00 às 12:00',
        monthlyGrant: 880.0,
        transportationGrant: 140.0,
        advisorProfessorName: 'Prof. Dr. Mauro Abreu',
        advisorProfessorId: 'SIAPE555666',
        supervisorName: 'Henrique Leal',
        supervisorRole: 'Químico Analista',
        internshipSector: 'Controle de Qualidade',
        technicalActivities: 'Análises laboratoriais, emissão de certificados de qualidade.',
        insuranceRequired: false,
        ...insuranceData('2026-01-05', '2027-01-04'),
        approvedAt: new Date('2025-12-15'),
        internshipExtensionRequested: true,
        internshipExtensionRequestedAt: new Date('2026-11-20'),
        internshipExtensionReason: 'A estudante tem desempenho excelente e o projeto ainda não foi concluído. Solicitamos prorrogação por mais 6 meses.',
        internshipExtensionStartDate: new Date('2027-01-05'),
        internshipExtensionEndDate: new Date('2027-07-04'),
      },
    });

    const contractPdfPath10 = await generateTcePdf(internship10.id);
    const reportPdfPath10 = await copyOfficialTemplatePdf(internship10.id, 'PERIODIC_REPORT');
    await prisma.document.createMany({
      data: [
        { type: 'SIGNED_CONTRACT', status: 'APPROVED', internshipId: internship10.id, fileUrl: contractPdfPath10 },
        { type: 'PERIODIC_REPORT', status: 'APPROVED', internshipId: internship10.id, fileUrl: reportPdfPath10 },
      ],
    });
  }

  // Estágio 11: APROVADO via agente integrador (Matheus)
  if (profile11) {
    const internship11 = await prisma.internship.create({
      data: {
        studentId: profile11.id,
        status: 'APPROVED',
        type: 'INTEGRATOR',
        studentGender: 'MALE',
        studentAddressStreet: 'Rua Engenheiro Souza Filho',
        studentAddressNumber: '742',
        studentAddressDistrict: 'Parque Ambaí',
        studentAddressCityState: 'Campos dos Goytacazes/RJ',
        studentAddressCep: '28048-080',
        studentPhone: '(22) 96543-2109',
        studentCpf: '77788899910',
        studentCourse: 'TEC_ADM_INTEGRADO',
        studentCoursePeriod: '3º ano',
        studentSchoolYear: '2024',
        companyName: 'Grupo Varejo Norte Fluminense',
        companyCnpj: '22000333000144',
        companyRepresentativeName: 'Letícia Moura',
        companyRepresentativeRole: 'Supervisora de RH',
        companyAddressStreet: 'Av. Nilo Peçanha',
        companyAddressNumber: '350',
        companyAddressDistrict: 'Centro',
        companyAddressCityState: 'Campos dos Goytacazes/RJ',
        companyAddressCep: '28010-411',
        companyEmail: 'rh@grupovarejo.com.br',
        companyPhone: '(22) 3010-5500',
        modality: 'PRESENCIAL',
        startDate: new Date('2027-01-18'),
        endDate: new Date('2027-07-18'),
        weeklyHours: 20,
        dailyHours: '13:00 às 17:00',
        monthlyGrant: 700.0,
        transportationGrant: 110.0,
        advisorProfessorName: 'Prof. Msc. Simone Araujo',
        advisorProfessorId: 'SIAPE666777',
        supervisorName: 'Rodrigo Fonseca',
        supervisorRole: 'Coordenador Administrativo',
        internshipSector: 'Administrativo/Comercial',
        technicalActivities: 'Auxílio em rotinas administrativas, controle de documentos e atendimento.',
        insuranceRequired: false,
        approvedAt: new Date('2026-11-25'),
      },
    });

    const tcePdfPath11 = await generateTcePdf(internship11.id, 'TCE');
    await prisma.document.create({
      data: { type: 'TCE', status: 'APPROVED', internshipId: internship11.id, fileUrl: tcePdfPath11 },
    });
  }

  // Estágio 12: EM ANDAMENTO com rescisão antecipada solicitada (Larissa)
  if (profile12) {
    const internship12 = await prisma.internship.create({
      data: {
        studentId: profile12.id,
        status: 'IN_PROGRESS',
        type: 'DIRECT',
        studentGender: 'FEMALE',
        studentAddressStreet: 'Rua Coronel Leite',
        studentAddressNumber: '88',
        studentAddressDistrict: 'Horto',
        studentAddressCityState: 'Campos dos Goytacazes/RJ',
        studentAddressCep: '28020-420',
        studentPhone: '(22) 95432-1098',
        studentCpf: '88899900011',
        studentCourse: 'BSI',
        studentCoursePeriod: '8º período',
        studentSchoolYear: '2025',
        companyName: 'DataPrime Analytics',
        companyCnpj: '33000444000155',
        companyRepresentativeName: 'André Vasconcelos',
        companyRepresentativeRole: 'Head de Dados',
        companyAddressStreet: 'Rua Tenente Coronel Cardoso',
        companyAddressNumber: '660',
        companyAddressDistrict: 'Centro',
        companyAddressCityState: 'Campos dos Goytacazes/RJ',
        companyAddressCep: '28010-100',
        companyEmail: 'rh@dataprime.com.br',
        companyPhone: '(22) 3355-8800',
        modality: 'REMOTO',
        startDate: new Date('2026-02-02'),
        endDate: new Date('2027-02-01'),
        weeklyHours: 30,
        dailyHours: '09:00 às 15:00',
        monthlyGrant: 1100.0,
        transportationGrant: 0.0,
        advisorProfessorName: 'Prof. Dr. Leandro Vieira',
        advisorProfessorId: 'SIAPE777888',
        supervisorName: 'Camilla Torres',
        supervisorRole: 'Cientista de Dados Sênior',
        internshipSector: 'Ciência de Dados',
        technicalActivities: 'Análise exploratória de dados, criação de modelos preditivos.',
        insuranceRequired: false,
        ...insuranceData('2026-02-02', '2027-02-01'),
        approvedAt: new Date('2026-01-20'),
        earlyTerminationRequested: true,
        earlyTerminationRequestedAt: new Date('2026-11-24'),
        earlyTerminationReason: 'A estudante foi aprovada em programa de intercâmbio internacional e precisa encerrar o estágio.',
      },
    });

    const contractPdfPath12 = await generateTcePdf(internship12.id);
    const reportPdfPath12 = await copyOfficialTemplatePdf(internship12.id, 'PERIODIC_REPORT');
    await prisma.document.createMany({
      data: [
        { type: 'SIGNED_CONTRACT', status: 'APPROVED', internshipId: internship12.id, fileUrl: contractPdfPath12 },
        { type: 'PERIODIC_REPORT', status: 'APPROVED', internshipId: internship12.id, fileUrl: reportPdfPath12 },
      ],
    });
  }

  // Estágio 13: DIRETO APROVADO aguardando TCE/PAE assinados (Fernanda)
  if (profile13) {
    await prisma.internship.create({
      data: {
        studentId: profile13.id,
        status: 'APPROVED',
        type: 'DIRECT',
        studentGender: 'FEMALE',
        studentAddressStreet: 'Rua Dez de Maio',
        studentAddressNumber: '410',
        studentAddressDistrict: 'Centro',
        studentAddressCityState: 'Itaperuna/RJ',
        studentAddressCep: '28300-020',
        studentPhone: '(22) 99812-3344',
        studentCpf: '99900011122',
        studentCourse: 'BSI',
        studentCoursePeriod: '5º período',
        studentSchoolYear: '2026',
        companyName: 'TechCorp Soluções Ltda',
        companyCnpj: '12345678000190',
        companyRepresentativeName: 'Marcelo Andrade',
        companyRepresentativeRole: 'Gerente de Tecnologia',
        companyAddressStreet: 'Av. Presidente Dutra',
        companyAddressNumber: '1200',
        companyAddressDistrict: 'Cidade Nova',
        companyAddressCityState: 'Itaperuna/RJ',
        companyAddressCep: '28300-000',
        companyEmail: 'rh@techcorp.com.br',
        companyPhone: '(22) 3822-4500',
        modality: 'PRESENCIAL',
        startDate: new Date('2026-12-14'),
        endDate: new Date('2027-12-13'),
        weeklyHours: 30,
        dailyHours: '08:00 às 14:00',
        monthlyGrant: 1100.0,
        transportationGrant: 180.0,
        advisorProfessorName: 'Prof. Dr. Carlos Eduardo Silva',
        advisorProfessorId: 'SIAPE123456',
        supervisorName: 'Juliana Pereira',
        supervisorRole: 'Desenvolvedora Sênior',
        internshipSector: 'Desenvolvimento Web',
        technicalActivities: 'Desenvolvimento de telas em React, criação de APIs e testes automatizados.',
        insuranceRequired: false,
        ...insuranceData('2026-12-14', '2027-12-13'),
        approvedAt: new Date('2026-11-30'),
      },
    });
  }

  for (const scenario of STATUS_SCENARIOS) {
    await createScenario(scenario, defaultPassword);
  }

  console.log('🎯 Estágios criados');
  console.log('\n✅ Seed concluído!');
  console.log('\n📋 USUÁRIOS CRIADOS:');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('👨‍💼 ADMIN:');
  console.log(`   📧 ${adminSeedEmail}`);
  console.log('\n🎓 ESTUDANTES:');
  console.log('   1️⃣  joao.silva@estudante.iff.edu.br - EM ANÁLISE');
  console.log('   2️⃣  maria.oliveira@estudante.iff.edu.br - APROVADO');
  console.log('   3️⃣  pedro.santos@estudante.iff.edu.br - EM ANDAMENTO');
  console.log('   4️⃣  ana.costa@estudante.iff.edu.br - FINALIZADO - Concluído (100%)');
  console.log('   5️⃣  lucas.lima@estudante.iff.edu.br - CANCELADO');
  console.log('   6️⃣  carla.mendes@estudante.iff.edu.br - EM ANÁLISE');
  console.log('   7️⃣  bruno.oliveira@estudante.iff.edu.br - FINALIZADO RECENTE (sem documentos finais) ⭐');
  console.log('   8️⃣  rafaela.lima@estudante.iff.edu.br - REJEITADO (aguardando correção)');
  console.log('   9️⃣  gabriel.ferreira@estudante.iff.edu.br - EM ANÁLISE (doc TCE em análise)');
  console.log('   🔟  isabela.santos@estudante.iff.edu.br - EM ANDAMENTO (extensão solicitada)');
  console.log('   1️⃣1️⃣  matheus.cardoso@estudante.iff.edu.br - APROVADO (integrador)');
  console.log('   1️⃣2️⃣  larissa.monteiro@estudante.iff.edu.br - EM ANDAMENTO (rescisão solicitada)');
  console.log('   1️⃣3️⃣  fernanda.rocha@estudante.iff.edu.br - APROVADO direto (baixar TCE oficial)');
  console.log('   1️⃣4️⃣  rafael.souza@estudante.iff.edu.br - SEM ESTÁGIO (demo)');
  console.log('   1️⃣5️⃣  camila.duarte@estudante.iff.edu.br - SEM ESTÁGIO (ensaio)');
  console.log('\n🧪 UM ESTÁGIO POR SUBSTATUS:');
  for (const scenario of STATUS_SCENARIOS) {
    console.log(`   • ${scenario.email} - ${scenario.label}`);
  }
  console.log('\n🏢 EMPRESAS:');
  console.log('   📧 rh@techcorp.com.br');
  console.log('   📧 contato@agrosul.com.br');
  console.log('   📧 recrutamento@medicore.com.br');
  console.log('   📧 jobs@brisklog.com.br');
  console.log('\n📌 VAGAS CRIADAS:');
  console.log('   ✅ 16 vagas no total; jobs@brisklog.com.br tem uma vaga de cada status');
  console.log('\n⭐ TESTE DE DOCUMENTOS FINAIS:');
  console.log('   Use bruno.oliveira@estudante.iff.edu.br para testar:');
  console.log('   - Download de templates TRE e RFE');
  console.log('   - Upload de documentos finais');
  console.log('   - Aprovação pelo admin');
  console.log('\n🔐 SENHA PADRÃO (ESTUDANTES/EMPRESAS): 123456');
  console.log('🔐 SENHA ADMIN: definida por ADMIN_SEED_PASSWORD');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
}

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async (e) => {
    console.error('❌ Erro durante o seed:', e);
    await prisma.$disconnect();
    process.exit(1);
  });
