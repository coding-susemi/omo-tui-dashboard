param([string]$Source, [string]$OutputDir)
$ErrorActionPreference = 'Stop'
# Paint the xterm cell grid in one batch, retaining RGB, inverse and bold.
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
public static class Grid {
    public static void Paint(string file, string output) {
        var lines = File.ReadAllLines(file);
        var size = lines[0].Split('\t');
        using (var image = new Bitmap(int.Parse(size[0])*10, int.Parse(size[1])*22))
        using (var g = Graphics.FromImage(image))
        using (var regular = new Font("Consolas", 17, FontStyle.Regular, GraphicsUnit.Pixel))
        using (var bold = new Font("Consolas", 17, FontStyle.Bold, GraphicsUnit.Pixel))
        using (var wide = new Font("Malgun Gothic", 16, FontStyle.Regular, GraphicsUnit.Pixel))
        using (var emoji = new Font("Segoe UI Emoji", 16, FontStyle.Regular, GraphicsUnit.Pixel))
        using (var brush = new SolidBrush(Color.Black))
        using (var format = new StringFormat(StringFormat.GenericTypographic)) {
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
            for (int pass=0; pass<2; pass++) {
                for (int i=1; i<lines.Length; i++) {
                    var c = lines[i].Split('\t');
                    int x=int.Parse(c[0])*10, y=int.Parse(c[1])*22;
                    brush.Color = Color.FromArgb(int.Parse(c[4-pass]) | (255 << 24));
                    if (pass==0) g.FillRectangle(brush,x,y,int.Parse(c[2])*10,22);
                    else if (c[6].Trim().Length>0)
                        g.DrawString(c[6], char.IsSurrogate(c[6][0]) ? emoji :
                            c[2]=="2" ? wide : c[5]=="1" ? bold : regular, brush, x,y,format);
                }
            }
            image.Save(output, ImageFormat.Png);
        }
    }
}
'@
Get-ChildItem -LiteralPath $Source -Filter '*.cells' | ForEach-Object {
    [Grid]::Paint($_.FullName, (Join-Path $OutputDir ($_.BaseName + '.png')))
}
