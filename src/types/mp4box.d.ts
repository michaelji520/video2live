declare module 'mp4box' {
  const MP4Box: {
    createFile(keepMdatData?: boolean): any;
    DataStream: any;
    ISOFile: any;
  };
  export default MP4Box;
}
