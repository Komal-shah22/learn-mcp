import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_RESOURCE_URIS } from "./widget-types";
import {
  orderFormHtml,
  ordersTableHtml,
  salesChartHtml,
} from "./widgets.generated";

interface WidgetResourceSpec {
  name: string;
  uri: string;
  description: string;
  html: string;
}

const WIDGET_RESOURCES: WidgetResourceSpec[] = [
  {
    name: "Stockroom Orders Table",
    uri: WIDGET_RESOURCE_URIS.ordersTable,
    description:
      "Interactive React table of the signed-in company's Stockroom orders, linked to list_orders. Supports loading the next page through the host.",
    html: ordersTableHtml,
  },
  {
    name: "Stockroom Sales Chart",
    uri: WIDGET_RESOURCE_URIS.salesChart,
    description:
      "Interactive React bar chart of the signed-in company's sales summary by month, product or customer, linked to get_sales_summary.",
    html: salesChartHtml,
  },
  {
    name: "Stockroom Order Form",
    uri: WIDGET_RESOURCE_URIS.orderForm,
    description:
      "Interactive React order-entry form, linked to show_order_form. Calls create_order back through the host after the user submits.",
    html: orderFormHtml,
  },
];

/**
 * Registers the three self-contained widget bundles as ui:// resources. Each
 * bundle inlines React, ext-apps and its own styles, so no CSP domains are
 * requested and nothing is fetched from a CDN.
 */
export function registerWidgetResources(server: McpServer): void {
  for (const widget of WIDGET_RESOURCES) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      {
        description: widget.description,
        _meta: {
          ui: {
            prefersBorder: true,
          },
        },
      },
      async () => ({
        contents: [
          {
            uri: widget.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: widget.html,
          },
        ],
      })
    );
  }
}
