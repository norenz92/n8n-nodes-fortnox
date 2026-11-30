import type {
	ICredentialTestFunctions,
	ICredentialsDecrypted,
	IDataObject,
	IExecuteFunctions,
	INodeCredentialTestResult,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { articleFields, articleOperations } from './ArticleDescription';
import { customerFields, customerOperations } from './CustomerDescription';
import { fortnoxApiRequest, fortnoxApiRequestAllItems } from './GenericFunctions';
import { invoiceFields, invoiceOperations } from './InvoiceDescription';
import { orderFields, orderOperations } from './OrderDescription';

/**
 * Strip empty/default values from row objects so Fortnox can auto-fill from article settings.
 * Specifically, omitting AccountNumber lets Fortnox use the article's pre-assigned account.
 */
/**
 * Parse the "Invoice Rows (JSON)" parameter, which may be a JSON string
 * or an already-evaluated array (when set through an expression).
 * Returns null when the parameter is empty.
 */
function parseRowsJson(
	this: IExecuteFunctions,
	value: string | IDataObject[] | undefined,
	itemIndex: number,
): IDataObject[] | null {
	if (value === undefined || value === null) return null;
	if (Array.isArray(value)) return value as IDataObject[];
	if (typeof value === 'string') {
		if (value.trim() === '') return null;
		let parsed: unknown;
		try {
			parsed = JSON.parse(value);
		} catch {
			throw new NodeOperationError(this.getNode(), 'Invalid JSON in Invoice Rows (JSON) field', {
				itemIndex,
			});
		}
		if (!Array.isArray(parsed)) {
			throw new NodeOperationError(this.getNode(), 'Invoice Rows (JSON) must be a JSON array', {
				itemIndex,
			});
		}
		return parsed as IDataObject[];
	}
	return null;
}

function stripEmptyRowDefaults(rows: IDataObject[]): IDataObject[] {
	return rows.map((row) => {
		const cleaned: IDataObject = {};
		for (const [k, v] of Object.entries(row)) {
			if (v === '' || v === null || v === undefined) continue;
			// Strip AccountNumber when it's 0 (number default from fixedCollection)
			// or "0" (string, possible from JSON input) — 0 is never a valid account number
			if (k === 'AccountNumber' && (v === 0 || v === '0')) continue;
			cleaned[k] = v;
		}
		return cleaned;
	});
}

export class Fortnox implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Fortnox',
		name: 'fortnox',
		icon: 'file:fortnox.svg',
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description: 'Interact with the Fortnox accounting API',
		defaults: {
			name: 'Fortnox',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'fortnoxApi',
				required: true,
				testedBy: 'fortnoxApiTest',
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Article',
						value: 'article',
					},
					{
						name: 'Company Information',
						value: 'companyInformation',
					},
					{
						name: 'Customer',
						value: 'customer',
					},
					{
						name: 'Invoice',
						value: 'invoice',
					},
					{
						name: 'Order',
						value: 'order',
					},
				],
				default: 'invoice',
			},
			{
				displayName: 'Tenant ID',
				name: 'tenantId',
				type: 'string',
				default: '',
				required: true,
				description:
					'The numeric tenant identifier for the Fortnox company. Obtained from the Fortnox Auth Callback node during OAuth consent onboarding.',
			},
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['companyInformation'] } },
				options: [
					{
						name: 'Get',
						value: 'get',
						action: 'Get company information',
						description: 'Retrieve company information from Fortnox',
					},
				],
				default: 'get',
			},
			...articleOperations,
			...articleFields,
			...customerOperations,
			...customerFields,
			...invoiceOperations,
			...invoiceFields,
			...orderOperations,
			...orderFields,
		],
	};

	methods = {
		credentialTest: {
			async fortnoxApiTest(
				this: ICredentialTestFunctions,
				credential: ICredentialsDecrypted,
			): Promise<INodeCredentialTestResult> {
				const { clientId, clientSecret } = credential.data!;

				if (!clientId || !clientSecret) {
					return {
						status: 'Error',
						message: 'Client ID and Client Secret are required',
					};
				}

				return {
					status: 'OK',
					message: 'Credentials are configured. Use the Fortnox Auth nodes to onboard tenants.',
				};
			},
		},
	};

	async execute(this: IExecuteFunctions) {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const resource = this.getNodeParameter('resource', 0);
		const operation = this.getNodeParameter('operation', 0);

		for (let i = 0; i < items.length; i++) {
			try {
				let responseData: IDataObject | IDataObject[] | undefined;

				if (resource === 'companyInformation') {
					if (operation === 'get') {
						const response = await fortnoxApiRequest.call(this, 'GET', '/3/companyinformation');
						responseData = response.CompanyInformation as IDataObject;
					}
				}

				if (resource === 'invoice') {
					if (operation === 'create') {
						const customerNumber = this.getNodeParameter('customerNumber', i) as string;
						const invoiceRows = this.getNodeParameter('invoiceRows', i) as IDataObject;
						const invoiceRowsJson = this.getNodeParameter('invoiceRowsJson', i) as string | IDataObject[];
						const additionalFields = this.getNodeParameter('additionalFields', i) as IDataObject;

						const body: IDataObject = {
							Invoice: {
								CustomerNumber: customerNumber,
							} as IDataObject,
						};

						const invoiceBody = body.Invoice as IDataObject;

						// Normalize rows: JSON input takes priority over fixedCollection
						let rows: IDataObject[] = [];
						const jsonRows = parseRowsJson.call(this, invoiceRowsJson, i);
						if (jsonRows) {
							rows = jsonRows;
						} else if (invoiceRows.row) {
							rows = invoiceRows.row as IDataObject[];
						}

						// Filter zero-price rows if enabled
						const excludeZero = (additionalFields.excludeZeroPriceRows as boolean) || false;
						if (excludeZero) {
							rows = rows.filter((row) => Number(row.Price) !== 0);
						}
						delete additionalFields.excludeZeroPriceRows;

						rows = stripEmptyRowDefaults(rows);

						if (rows.length > 0) {
							invoiceBody.InvoiceRows = rows;
						}

						for (const key of Object.keys(additionalFields)) {
							if (additionalFields[key] !== '') {
								invoiceBody[key] = additionalFields[key];
							}
						}

						const response = await fortnoxApiRequest.call(this, 'POST', '/3/invoices', body);
						responseData = response.Invoice as IDataObject;
					}

					if (operation === 'get') {
						const documentNumber = this.getNodeParameter('documentNumber', i) as string;
						const response = await fortnoxApiRequest.call(this, 'GET', `/3/invoices/${documentNumber}`);
						responseData = response.Invoice as IDataObject;
					}

					if (operation === 'getMany') {
						const returnAll = this.getNodeParameter('returnAll', i) as boolean;
						const filters = this.getNodeParameter('filters', i) as IDataObject;
						const qs: IDataObject = {};

						for (const key of Object.keys(filters)) {
							if (filters[key] !== '') {
								qs[key] = filters[key];
							}
						}

						if (returnAll) {
							responseData = await fortnoxApiRequestAllItems.call(
								this,
								'GET',
								'/3/invoices',
								'Invoices',
								{},
								qs,
							);
						} else {
							const limit = this.getNodeParameter('limit', i) as number;
							qs.limit = limit;
							const response = await fortnoxApiRequest.call(this, 'GET', '/3/invoices', {}, qs);
							responseData = response.Invoices as IDataObject[];
						}
					}

					if (operation === 'update') {
						const documentNumber = this.getNodeParameter('documentNumber', i) as string;
						const updateFields = this.getNodeParameter('updateFields', i) as IDataObject;

						const body: IDataObject = {
							Invoice: {} as IDataObject,
						};

						const invoiceBody = body.Invoice as IDataObject;

						// JSON rows replace all rows on the draft and take priority over
						// the Invoice Rows collection in Update Fields.
						const updateRowsJson = parseRowsJson.call(
							this,
							this.getNodeParameter('invoiceRowsJson', i, '') as string | IDataObject[],
							i,
						);
						if (updateRowsJson) {
							let jsonRows = updateRowsJson;
							if ((updateFields.excludeZeroPriceRows as boolean) || false) {
								jsonRows = jsonRows.filter((row) => Number(row.Price) !== 0);
							}
							jsonRows = stripEmptyRowDefaults(jsonRows);
							if (jsonRows.length > 0) {
								invoiceBody.InvoiceRows = jsonRows;
							}
							delete updateFields.InvoiceRows;
						}

						if (updateFields.InvoiceRows) {
							let updateRows = (updateFields.InvoiceRows as IDataObject).row as IDataObject[];

							// Filter zero-price rows if enabled
							const excludeZeroUpdate = (updateFields.excludeZeroPriceRows as boolean) || false;
							if (excludeZeroUpdate && updateRows) {
								updateRows = updateRows.filter((row) => Number(row.Price) !== 0);
							}

							if (updateRows) {
								updateRows = stripEmptyRowDefaults(updateRows);
							}

							if (updateRows && updateRows.length > 0) {
								invoiceBody.InvoiceRows = updateRows;
							}
							delete updateFields.InvoiceRows;
						}
						delete updateFields.excludeZeroPriceRows;

						for (const key of Object.keys(updateFields)) {
							if (updateFields[key] !== '') {
								invoiceBody[key] = updateFields[key];
							}
						}

						const response = await fortnoxApiRequest.call(
							this,
							'PUT',
							`/3/invoices/${documentNumber}`,
							body,
						);
						responseData = response.Invoice as IDataObject;
					}

					if (operation === 'bookkeep') {
						const documentNumber = this.getNodeParameter('documentNumber', i) as string;
						const response = await fortnoxApiRequest.call(
							this,
							'PUT',
							`/3/invoices/${documentNumber}/bookkeep`,
						);
						responseData = response.Invoice as IDataObject;
					}

					if (operation === 'cancel') {
						const documentNumber = this.getNodeParameter('documentNumber', i) as string;
						const response = await fortnoxApiRequest.call(
							this,
							'PUT',
							`/3/invoices/${documentNumber}/cancel`,
						);
						responseData = response.Invoice as IDataObject;
					}

					if (operation === 'credit') {
						const documentNumber = this.getNodeParameter('documentNumber', i) as string;
						const response = await fortnoxApiRequest.call(
							this,
							'PUT',
							`/3/invoices/${documentNumber}/credit`,
						);
						responseData = response.Invoice as IDataObject;
					}

					if (operation === 'send') {
						const documentNumber = this.getNodeParameter('documentNumber', i) as string;
						// IMPORTANT: Fortnox email endpoint uses GET, not POST
						const response = await fortnoxApiRequest.call(
							this,
							'GET',
							`/3/invoices/${documentNumber}/email`,
						);
						responseData = response.Invoice as IDataObject;
					}
				}

				if (resource === 'article') {
					if (operation === 'create') {
						const description = this.getNodeParameter('description', i) as string;
						const additionalFields = this.getNodeParameter('additionalFields', i) as IDataObject;
						const body: IDataObject = { Article: { Description: description } as IDataObject };
						const articleBody = body.Article as IDataObject;
						for (const key of Object.keys(additionalFields)) {
							if (additionalFields[key] !== '') {
								articleBody[key] = additionalFields[key];
							}
						}
						const response = await fortnoxApiRequest.call(this, 'POST', '/3/articles', body);
						responseData = response.Article as IDataObject;
					}

					if (operation === 'get') {
						const articleNumber = this.getNodeParameter('articleNumber', i) as string;
						const response = await fortnoxApiRequest.call(this, 'GET', `/3/articles/${articleNumber}`);
						responseData = response.Article as IDataObject;
					}

					if (operation === 'getMany') {
						const returnAll = this.getNodeParameter('returnAll', i) as boolean;
						const filters = this.getNodeParameter('filters', i) as IDataObject;
						const qs: IDataObject = {};
						for (const key of Object.keys(filters)) {
							if (filters[key] !== '') {
								qs[key] = filters[key];
							}
						}
						if (returnAll) {
							responseData = await fortnoxApiRequestAllItems.call(
								this,
								'GET',
								'/3/articles',
								'Articles',
								{},
								qs,
							);
						} else {
							const limit = this.getNodeParameter('limit', i) as number;
							qs.limit = limit;
							const response = await fortnoxApiRequest.call(this, 'GET', '/3/articles', {}, qs);
							responseData = response.Articles as IDataObject[];
						}
					}

					if (operation === 'update') {
						const articleNumber = this.getNodeParameter('articleNumber', i) as string;
						const updateFields = this.getNodeParameter('updateFields', i) as IDataObject;
						const body: IDataObject = { Article: {} as IDataObject };
						const articleBody = body.Article as IDataObject;
						for (const key of Object.keys(updateFields)) {
							if (updateFields[key] !== '') {
								articleBody[key] = updateFields[key];
							}
						}
						const response = await fortnoxApiRequest.call(
							this,
							'PUT',
							`/3/articles/${articleNumber}`,
							body,
						);
						responseData = response.Article as IDataObject;
					}

					if (operation === 'delete') {
						const articleNumber = this.getNodeParameter('articleNumber', i) as string;
						await fortnoxApiRequest.call(this, 'DELETE', `/3/articles/${articleNumber}`);
						responseData = { success: true } as IDataObject;
					}
				}

				if (resource === 'customer') {
					if (operation === 'create') {
						const name = this.getNodeParameter('name', i) as string;
						const additionalFields = this.getNodeParameter('additionalFields', i) as IDataObject;
						const body: IDataObject = { Customer: { Name: name } as IDataObject };
						const customerBody = body.Customer as IDataObject;
						for (const key of Object.keys(additionalFields)) {
							if (additionalFields[key] !== '') {
								customerBody[key] = additionalFields[key];
							}
						}
						const response = await fortnoxApiRequest.call(this, 'POST', '/3/customers', body);
						responseData = response.Customer as IDataObject;
					}

					if (operation === 'get') {
						const customerNumber = this.getNodeParameter('customerNumber', i) as string;
						const response = await fortnoxApiRequest.call(this, 'GET', `/3/customers/${customerNumber}`);
						responseData = response.Customer as IDataObject;
					}

					if (operation === 'getMany') {
						const returnAll = this.getNodeParameter('returnAll', i) as boolean;
						const filters = this.getNodeParameter('filters', i) as IDataObject;
						const qs: IDataObject = {};
						for (const key of Object.keys(filters)) {
							if (filters[key] !== '') {
								qs[key] = filters[key];
							}
						}
						if (returnAll) {
							responseData = await fortnoxApiRequestAllItems.call(
								this,
								'GET',
								'/3/customers',
								'Customers',
								{},
								qs,
							);
						} else {
							const limit = this.getNodeParameter('limit', i) as number;
							qs.limit = limit;
							const response = await fortnoxApiRequest.call(this, 'GET', '/3/customers', {}, qs);
							responseData = response.Customers as IDataObject[];
						}
					}

					if (operation === 'update') {
						const customerNumber = this.getNodeParameter('customerNumber', i) as string;
						const updateFields = this.getNodeParameter('updateFields', i) as IDataObject;
						const body: IDataObject = { Customer: {} as IDataObject };
						const customerBody = body.Customer as IDataObject;
						for (const key of Object.keys(updateFields)) {
							if (updateFields[key] !== '') {
								customerBody[key] = updateFields[key];
							}
						}
						const response = await fortnoxApiRequest.call(
							this,
							'PUT',
							`/3/customers/${customerNumber}`,
							body,
						);
						responseData = response.Customer as IDataObject;
					}

					if (operation === 'delete') {
						const customerNumber = this.getNodeParameter('customerNumber', i) as string;
						await fortnoxApiRequest.call(this, 'DELETE', `/3/customers/${customerNumber}`);
						responseData = { success: true } as IDataObject;
					}
				}

				if (resource === 'order') {
					if (operation === 'create') {
						const customerNumber = this.getNodeParameter('customerNumber', i) as string;
						const orderRows = this.getNodeParameter('orderRows', i) as IDataObject;
						const additionalFields = this.getNodeParameter('additionalFields', i) as IDataObject;
						const body: IDataObject = {
							Order: { CustomerNumber: customerNumber } as IDataObject,
						};
						const orderBody = body.Order as IDataObject;
						if (orderRows.row) {
							const rows = stripEmptyRowDefaults(orderRows.row as IDataObject[]);
							orderBody.OrderRows = rows;
						}
						for (const key of Object.keys(additionalFields)) {
							if (additionalFields[key] !== '') {
								orderBody[key] = additionalFields[key];
							}
						}
						const response = await fortnoxApiRequest.call(this, 'POST', '/3/orders', body);
						responseData = response.Order as IDataObject;
					}

					if (operation === 'get') {
						const documentNumber = this.getNodeParameter('documentNumber', i) as string;
						const response = await fortnoxApiRequest.call(this, 'GET', `/3/orders/${documentNumber}`);
						responseData = response.Order as IDataObject;
					}

					if (operation === 'getMany') {
						const returnAll = this.getNodeParameter('returnAll', i) as boolean;
						const filters = this.getNodeParameter('filters', i) as IDataObject;
						const qs: IDataObject = {};
						for (const key of Object.keys(filters)) {
							if (filters[key] !== '') {
								qs[key] = filters[key];
							}
						}
						if (returnAll) {
							responseData = await fortnoxApiRequestAllItems.call(
								this,
								'GET',
								'/3/orders',
								'Orders',
								{},
								qs,
							);
						} else {
							const limit = this.getNodeParameter('limit', i) as number;
							qs.limit = limit;
							const response = await fortnoxApiRequest.call(this, 'GET', '/3/orders', {}, qs);
							responseData = response.Orders as IDataObject[];
						}
					}

					if (operation === 'update') {
						const documentNumber = this.getNodeParameter('documentNumber', i) as string;
						const updateFields = this.getNodeParameter('updateFields', i) as IDataObject;
						const body: IDataObject = { Order: {} as IDataObject };
						const orderBody = body.Order as IDataObject;
						// Handle OrderRows nested fixedCollection
						if (updateFields.OrderRows) {
							const orderUpdateRows = stripEmptyRowDefaults(
								(updateFields.OrderRows as IDataObject).row as IDataObject[],
							);
							orderBody.OrderRows = orderUpdateRows;
							delete updateFields.OrderRows;
						}
						for (const key of Object.keys(updateFields)) {
							if (updateFields[key] !== '') {
								orderBody[key] = updateFields[key];
							}
						}
						const response = await fortnoxApiRequest.call(
							this,
							'PUT',
							`/3/orders/${documentNumber}`,
							body,
						);
						responseData = response.Order as IDataObject;
					}

					if (operation === 'cancel') {
						const documentNumber = this.getNodeParameter('documentNumber', i) as string;
						const response = await fortnoxApiRequest.call(
							this,
							'PUT',
							`/3/orders/${documentNumber}/cancel`,
						);
						responseData = response.Order as IDataObject;
					}

					if (operation === 'createInvoice') {
						const documentNumber = this.getNodeParameter('documentNumber', i) as string;
						// IMPORTANT: createinvoice returns { Invoice: {...} }, NOT { Order: {...} }
						const response = await fortnoxApiRequest.call(
							this,
							'PUT',
							`/3/orders/${documentNumber}/createinvoice`,
						);
						responseData = response.Invoice as IDataObject;
					}
				}

				const executionData = this.helpers.constructExecutionMetaData(
					this.helpers.returnJsonArray(responseData as IDataObject),
					{ itemData: { item: i } },
				);
				returnData.push(...executionData);
			} catch (error) {
				if (this.continueOnFail()) {
					const executionData = this.helpers.constructExecutionMetaData(
						this.helpers.returnJsonArray({ error: (error as Error).message }),
						{ itemData: { item: i } },
					);
					returnData.push(...executionData);
					continue;
				}
				throw error;
			}
		}
		return [returnData];
	}
}
